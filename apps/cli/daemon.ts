import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { health } from './maintenance.js';

const label = 'ai.pepsidot.gateway';
const task = 'PepsiDot Gateway';
const command = (file: string,args: string[]) =>
  execFileSync(file,args,{windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const xml = (text: string) => text.replace(/[<>&"']/g,char=>({
  '<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&apos;',
})[char]!);
const windowsArgument = (text:string) => '"' + text.replace(/(\\*)"/g,'$1$1\\"').replace(/\\+$/,'$&$&') + '"';
const unitArgument = (text:string) => JSON.stringify(text.replaceAll('%','%%').replaceAll('$','$$'));
const write = (file:string,text:string) => { mkdirSync(dirname(file),{recursive:true}); writeFileSync(file,text,{mode:0o600}); };

function startupFile() {
  const roaming = process.env.APPDATA ?? join(homedir(),'AppData','Roaming');
  return join(roaming,'Microsoft','Windows','Start Menu','Programs','Startup',task+'.vbs');
}

export function startupPidFile(home: string) {
  return join(home,'data','gateway-startup.pid');
}

function writeHiddenLauncher(file: string, args: string[]) {
  if (args.some(arg => /[\r\n]/.test(arg))) throw new Error('启动器参数不得包含换行');
  const commandLine = args.map(windowsArgument).join(' ').replaceAll('"','""');
  mkdirSync(dirname(file), { recursive:true });
  writeFileSync(file,'\uFEFFSet shell = CreateObject("WScript.Shell")\r\nWScript.Quit shell.Run("' +
    commandLine + '", 0, True)\r\n','utf16le');
}

function accessDenied(error: unknown) {
  if (!(error instanceof Error)) return false;
  const stderr = 'stderr' in error ? error.stderr : undefined;
  const output = Buffer.isBuffer(stderr) ? stderr.toString('latin1') : String(stderr ?? error.message);
  if (/access is denied|0x80070005|EACCES/i.test(output)) return true;
  if (Buffer.isBuffer(stderr) && /拒绝访问|拒絕存取/.test(new TextDecoder('gb18030').decode(stderr))) return true;
  // Both Windows utilities emit diagnostics in the current console code page.
  const localized = spawnSync('net.exe',['helpmsg','5'],{windowsHide:true}).stdout
    ?.toString('latin1').trim();
  return !!localized && output.includes(localized);
}

async function uninstallStartup(file:string, home:string, port:number) {
  const pidPath = startupPidFile(home);
  unlinkSync(file);
  try {
    const pid = Number(readFileSync(pidPath,'utf8'));
    if ((await health(port))?.pid === pid) {
      process.kill(pid);
      const deadline = Date.now() + 2000;
      while (true) {
        try { process.kill(pid, 0); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') break;
          throw error;
        }
        if (Date.now() >= deadline) throw new Error('旧网关尚未退出');
        await delay(100);
      }
    }
  } catch (error) {
    if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
  try { unlinkSync(pidPath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return 'Windows 当前用户启动项已卸载';
}

export async function daemon(action: string, entry: string, home: string, port: number) {
  if (!['install','uninstall','status','restart'].includes(action)) {
    throw new Error('用法 pepsidot daemon install | uninstall | status | restart');
  }
  const args = [process.execPath,entry,'gateway-worker','--standalone','--home',home];
  if (process.platform === 'win32') {
    const launcher = join(home,'data','gateway-launch.vbs');
    const startup = startupFile();
    if (action === 'install') {
      writeHiddenLauncher(launcher,args);
      const taskXml = join(home,'data','gateway-task.xml');
      const user = (process.env.USERDOMAIN ? process.env.USERDOMAIN + '\\' : '') + userInfo().username;
      writeFileSync(taskXml,'\uFEFF'+`<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><LogonTrigger><UserId>${xml(user)}</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Owner"><UserId>${xml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
  <Hidden>true</Hidden><RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure></Settings>
  <Actions Context="Owner"><Exec><Command>wscript.exe</Command><Arguments>//B //NoLogo ${xml(windowsArgument(launcher))}</Arguments></Exec></Actions>
</Task>`,'utf16le');
      try {
        execFileSync('schtasks.exe',['/Create','/TN',task,'/XML',taskXml,'/F'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
      } catch (error) {
        if (!accessDenied(error)) throw error;
        unlinkSync(launcher);
        writeHiddenLauncher(startup,[...args,'--startup']);
        if (!(await health(port))) {
          const runner = spawn('wscript.exe',['//B','//NoLogo',startup],{
            windowsHide:true, detached:true, stdio:'ignore',
          });
          await new Promise<void>((resolve,reject)=>{
            runner.once('spawn',resolve);
            runner.once('error',reject);
          });
          runner.unref();
        }
        return 'Windows 当前用户启动项已注册';
      } finally { unlinkSync(taskXml); }
      if (existsSync(startup)) await uninstallStartup(startup,home,port);
      command('schtasks.exe',['/Run','/TN',task]);
      return 'Windows 登录任务已注册';
    }
    if (existsSync(startup)) {
      if (action === 'status') return 'Windows 当前用户启动项已注册 '+startup;
      if (action === 'restart') {
        await uninstallStartup(startup,home,port);
        return daemon('install', entry, home, port);
      }
      return uninstallStartup(startup,home,port);
    }
    if (action === 'status') return command('schtasks.exe',['/Query','/TN',task,'/V','/FO','LIST']);
    if (action === 'restart') {
      command('schtasks.exe',['/Query','/TN',task]);
      const prior = await health(port);
      try { command('schtasks.exe',['/End','/TN',task]); }
      catch (error) { if (prior) throw error; }
      if (prior) {
        const deadline = Date.now() + 8000;
        while ((await health(port))?.pid === prior.pid) {
          if (Date.now() >= deadline) throw new Error('旧网关尚未退出');
          await delay(100);
        }
      }
      command('schtasks.exe',['/Run','/TN',task]);
      return 'Windows 登录任务已重启';
    }
    try { command('schtasks.exe',['/End','/TN',task]); } catch { /* A registered task may be stopped already. */ }
    command('schtasks.exe',['/Delete','/TN',task,'/F']);
    if (existsSync(launcher)) unlinkSync(launcher);
    return 'Windows 登录任务已卸载';
  }
  if (process.platform === 'darwin') {
    const file = join(homedir(),'Library','LaunchAgents',label+'.plist');
    const domain = 'gui/'+process.getuid!();
    const service = domain+'/'+label;
    if (action === 'status') return command('launchctl',['print',service]);
    if (action === 'uninstall') {
      try { command('launchctl',['bootout',service]); } catch (error) { console.error(String(error)); }
      rmSync(file,{force:true});
      return 'launchd 服务已卸载';
    }
    if (action === 'restart' && !existsSync(file)) throw new Error('未找到已注册的 PepsiDot 守护任务');
    try { command('launchctl',['bootout',service]); } catch { /* First installation. */ }
    const logPath = join(home,'logs','daemon.log');
    mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
    write(file,`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${args.map(arg=>'<string>'+xml(arg)+'</string>').join('')}</array>
<key>StandardOutPath</key><string>${xml(logPath)}</string>
<key>StandardErrorPath</key><string>${xml(logPath)}</string>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
</dict></plist>\n`);
    command('launchctl',['bootstrap',domain,file]);
    return action === 'restart' ? 'launchd 服务已重启' : 'launchd 服务已注册';
  }
  if (process.platform === 'linux') {
    const unit = 'pepsidot.service';
    const file = join(process.env.XDG_CONFIG_HOME ?? join(homedir(),'.config'),'systemd','user',unit);
    if (action === 'status') return command('systemctl',['--user','show',unit,'--property=LoadState,ActiveState,MainPID']);
    if (action === 'restart') {
      command('systemctl',['--user','restart',unit]);
      return 'systemd 用户服务已重启';
    }
    if (action === 'install') {
      write(file,`[Unit]
Description=PepsiDot Gateway
After=network.target

[Service]
ExecStart=${args.map(unitArgument).join(' ')}
Restart=on-failure

[Install]
WantedBy=default.target
`);
      command('systemctl',['--user','daemon-reload']);
      command('systemctl',['--user','enable','--now',unit]);
      return 'systemd 用户服务已注册';
    }
    try { command('systemctl',['--user','disable','--now',unit]); } catch (error) { console.error(String(error)); }
    rmSync(file,{force:true});
    command('systemctl',['--user','daemon-reload']);
    return 'systemd 用户服务已卸载';
  }
  throw new Error('此平台没有配置守护进程入口');
}

export async function daemonRegistration(entry: string, home: string, port: number) {
  try {
    const detail = await daemon('status', entry, home, port);
    if (detail && !/^LoadState=not-found$/m.test(detail)) return { registered: true, detail };
  } catch { /* The platform service may be unavailable or unregistered. */ }
  return { registered: false };
}
