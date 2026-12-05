import assert from 'node:assert/strict';
import { Store } from '../../dist/packages/memory/store.js';
import { Memories } from '../../dist/packages/memory/memories.js';
import { configSchema } from '../../dist/packages/shared/config.js';
import { ollamaEmbeddings } from '../../dist/packages/router/embeddings.js';
import { OutboundNetworkAuditor } from '../../dist/packages/router/network.js';

const store = new Store(':memory:');
try {
  const config = configSchema.parse({ ollama: {
    url: process.env.PEPSIDOT_OLLAMA_URL ?? 'http://127.0.0.1:11434',
    embedding_model: process.env.PEPSIDOT_EVAL_EMBED_MODEL ?? 'nomic-embed-text',
  } });
  const memories = new Memories(store, config.ollama.embedding_model,
    ollamaEmbeddings(config, new OutboundNetworkAuditor(store)));
  const scope = { privacy: 'STRICT_LOCAL' };
  const signal = AbortSignal.timeout(65_000);
  const content = '王总负责审批研发团队的周报';
  const vectors = await memories.vector(scope, [content, '潮汐随月球与地球的引力变化'], signal);
  assert(vectors?.[0].length);
  const expected = memories.save({ kind: 'fact', importance: 0.7, content, privacy_level: 'STRICT_LOCAL' },
    { embedding: vectors[0] });
  memories.save({ kind: 'fact', importance: 0.5, content: '潮汐随月球与地球的引力变化', privacy_level: 'PUBLIC' },
    { embedding: vectors[1] });
  const found = await memories.search('谁负责审阅研发组每周报告', scope, signal);
  assert.equal(found[0]?.id, expected.id);
  assert.equal(memories.list('王总')[0]?.id, expected.id);
  const samples = [
    ['王总负责联系供应商确定交付日期', '问一下负责对接供货商的那位什么时候能送到'],
    ['周报每周五交给团队主管', '每周工作汇报哪一天交'],
    ['预算优先留给研发设备采购', '采购科研仪器的钱要先从哪里安排'],
    ['档案采用 PDF/A 格式长期保存', '电子材料归档用什么格式'],
    ['地图底图用白色便于论文印刷', '地理图层背景什么颜色更适合纸刊'],
    ['星云观测使用光谱仪估算元素组成', '用什么分析恒星气体含有哪些元素'],
    ['云杉幼苗适合在山地阴坡生长', '针叶树幼株在哪种坡向更好种'],
    ['岩层的年龄用铀铅同位素方法测定', '怎么给地质构造做年代鉴定'],
    ['海岸样本取自潮间带的沙滩', '滨海调查是在什么带采集标本'],
    ['潮汐最明显时出现在朔望附近', '海水涨落幅度最大和什么月相有关'],
    ['竹简应储存在恒温恒湿室', '古代书册需要什么保存环境'],
    ['古琴练习通常从指法和节奏开始', '传统弦乐初学从哪里入门'],
    ['雪线位置受坡向与海拔共同影响', '积雪界限主要由哪些地形因素决定'],
    ['冰川消融量每年用卫星遥感估算', '如何统计高山冰体每年的融化'],
    ['风洞模型主要用于检验升力与阻力', '气流实验装置可以测哪些空气动力参数'],
    ['露营需要携带防水帐篷和睡袋', '野外过夜要准备什么睡眠用品'],
    ['徒步计划优先选择补给点较多的路线', '步行线路怎么挑以便途中买到食物和水'],
    ['展览入场券在博物馆官网预约', '参观陈列活动在哪里买票'],
    ['菜谱里的盐量可以按口味减半', '做饭清单中钠调味品应怎么减少'],
    ['台历上用红色标注放假日期', '桌面日程以什么颜色提示休息日'],
  ];
  const supplied = await memories.vector(scope, samples.map(([text]) => text), signal);
  assert(supplied);
  const sampleIds = samples.map(([content], index) => memories.save({
    kind: 'fact', importance: 0.5, content, privacy_level: 'STRICT_LOCAL',
  }, { embedding: supplied[index] }).id);
  let top1 = 0;
  let top3 = 0;
  let top8 = 0;
  const misses = [];
  for (const [index, [, query]] of samples.entries()) {
    const result = await memories.search(query, scope, signal);
    if (result[0]?.id === sampleIds[index]) top1++;
    if (result.slice(0, 3).some(row => row.id === sampleIds[index])) top3++;
    if (result.some(row => row.id === sampleIds[index])) top8++;
    else {
      const vector = (await memories.vector(scope, [query], signal, 'query'))[0];
      const match = store.db.prepare('SELECT memory_id,distance FROM memories_vec WHERE embedding MATCH ? AND k=30 ORDER BY distance')
        .all(JSON.stringify(vector)).find(row => row.memory_id === sampleIds[index]);
      misses.push({ index, distance: match?.distance });
    }
  }
  let unrelatedTaint = false;
  // Keep this query outside both the lexical and semantic topics of the sample.
  await memories.search('龋齿根管治疗会疼吗', { privacy: 'PUBLIC' }, signal, () => { unrelatedTaint = true; });
  const audit = store.db.prepare('SELECT COUNT(*) AS requests,SUM(publicBytes) AS bytes FROM outbound_audit').get();
  assert.equal(audit.bytes, 0);
  console.log(JSON.stringify({ model: config.ollama.embedding_model, dimension: vectors[0].length, semanticMatch: true,
    sampleCount: samples.length, top1, top3, top8, misses, unrelatedTaint, ...audit }));
  assert.equal(unrelatedTaint, false, '与测试记忆无关的查询不应触发私密水位');
  if (process.argv.includes('--require-target')) assert(top8 / samples.length >= 0.9, 'Top 8 召回率低于 90%');
} finally {
  store.db.close();
}
