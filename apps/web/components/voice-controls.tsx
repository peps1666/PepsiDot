import { useEffect, useRef, useState } from 'react';
import { Icon } from '../icons.js';
import '../styles/dot-companion.css';

type RecognitionResult = ArrayLike<{ transcript: string }>;
type Recognition = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: { resultIndex: number; results: ArrayLike<RecognitionResult> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};
type RecognitionConstructor = new () => Recognition;
type SpeechWindow = Window & {
  SpeechRecognition?: RecognitionConstructor;
  webkitSpeechRecognition?: RecognitionConstructor;
  SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance;
};

function recognitionConstructor() {
  if (typeof window === 'undefined') return undefined;
  const browser = window as SpeechWindow;
  return [browser.SpeechRecognition, browser.webkitSpeechRecognition].find(api => typeof api === 'function');
}

export function speechRecognitionAvailable() {
  return recognitionConstructor() !== undefined;
}

export function speechSynthesisAvailable() {
  if (typeof window === 'undefined') return false;
  const browser = window as SpeechWindow;
  return typeof browser.speechSynthesis?.speak === 'function' &&
    typeof browser.speechSynthesis.cancel === 'function' &&
    typeof browser.SpeechSynthesisUtterance === 'function';
}

const recognitionErrors: Record<string, string> = {
  'not-allowed': '麦克风权限未开启。',
  'service-not-allowed': '浏览器无法使用语音识别服务。',
  'audio-capture': '无法访问麦克风。',
  'no-speech': '没有听到语音，请再试一次。',
  network: '语音识别服务连接失败。',
};

export function VoiceInputButton({ disabled, onTranscript, onError }: {
  disabled?: boolean;
  onTranscript: (text: string) => void;
  onError?: (msg: string) => void;
}) {
  const active = useRef<Recognition | null>(null);
  const [status, setStatus] = useState<'idle' | 'listening' | 'stopping'>('idle');
  const [message, setMessage] = useState('');
  const callbacks = useRef({ onTranscript, onError });

  useEffect(() => {
    callbacks.current = { onTranscript, onError };
  }, [onTranscript, onError]);

  useEffect(() => () => {
    const recognition = active.current;
    active.current = null;
    recognition?.abort();
  }, []);

  function reportError(error: string) {
    setMessage(error);
    callbacks.current.onError?.(error);
  }

  function toggle() {
    const running = active.current;
    if (running) {
      setStatus('stopping');
      try { running.stop(); } catch {
        active.current = null;
        setStatus('idle');
        reportError('无法停止语音输入。');
      }
      return;
    }

    const Recognition = recognitionConstructor();
    if (!Recognition) return;
    setMessage('');
    try {
      const recognition = new Recognition();
      recognition.lang = 'zh-CN';
      recognition.interimResults = false;
      recognition.continuous = false;
      recognition.onresult = event => {
        if (active.current !== recognition) return;
        const text = Array.from(event.results).slice(event.resultIndex)
          .map(result => result[0]?.transcript ?? '').join(' ').trim();
        if (text) callbacks.current.onTranscript(text);
      };
      recognition.onerror = event => {
        if (active.current !== recognition) return;
        active.current = null;
        setStatus('idle');
        if (event.error !== 'aborted') reportError(
          Object.hasOwn(recognitionErrors, event.error) ? recognitionErrors[event.error] : '语音识别失败。',
        );
      };
      recognition.onend = () => {
        if (active.current !== recognition) return;
        active.current = null;
        setStatus('idle');
      };
      active.current = recognition;
      setStatus('listening');
      recognition.start();
    } catch {
      active.current = null;
      setStatus('idle');
      reportError('无法启动语音输入。');
    }
  }

  const available = speechRecognitionAvailable();
  const recording = status !== 'idle';
  const label = recording ? '停止语音输入' : '语音输入';
  return <>
    <button type="button" className="dot-companion-button dot-voice-button"
      disabled={!available || status === 'stopping' || (disabled && !recording)}
      aria-label={label} aria-pressed={recording} title={available ? label : '当前浏览器不支持语音输入'} onClick={toggle}>
      {recording ? <Icon name="stop" /> : <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
        <rect x="9" y="3" width="6" height="12" rx="3" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21m-3 0h6" />
      </svg>}
    </button>
    {!onError && message && <span className="dot-voice-status" role="status">{message}</span>}
  </>;
}

function stripMarkdown(text: string) {
  return text
    .replace(/^ {0,3}(`{3,}|~{3,}).*\r?\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|(?![\s\S]))/gm, ' ')
    .replace(/!?\[([^\]\n]*)\]\([^\n)]*\)/g, '$1')
    .replace(/^[ \t]*(?:#{1,6}\s+|>\s?|[-+*]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, '')
    .replace(/^[ \t]*[-*_]{3,}[ \t]*$/gm, '')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/(`+)([^\n]+?)\1/g, '$2')
    .replace(/(\*{1,3}|_{1,3}|~~)(?=\S)(.+?)\1/g, '$2')
    .replace(/\\([\\`*_{}\[\]()#+.!>-])/g, '$1')
    .replace(/\s+/g, ' ').trim();
}

let currentSpeech: { utterance: SpeechSynthesisUtterance; finish: () => void } | null = null;

export function ReadAloudButton({ text }: { text: string }) {
  const pending = useRef<SpeechSynthesisUtterance | null>(null);
  const [speaking, setSpeaking] = useState(false);
  const [message, setMessage] = useState('');
  const plainText = stripMarkdown(text);

  useEffect(() => {
    setSpeaking(false);
    setMessage('');
    return () => {
      const utterance = pending.current;
      if (!utterance) return;
      pending.current = null;
      utterance.onend = null;
      utterance.onerror = null;
      if (currentSpeech?.utterance === utterance) {
        currentSpeech = null;
        window.speechSynthesis.cancel();
      }
    };
  }, [text]);

  if (!speechSynthesisAvailable()) return null;

  function toggle() {
    const engine = window.speechSynthesis;
    const interrupted = currentSpeech;
    if (interrupted) {
      const stoppedHere = interrupted.utterance === pending.current;
      interrupted.finish();
      engine.cancel();
      if (stoppedHere) return;
    }

    setMessage('');
    const utterance = new SpeechSynthesisUtterance(plainText);
    const finish = () => {
      if (pending.current !== utterance) return;
      pending.current = null;
      if (currentSpeech?.utterance === utterance) currentSpeech = null;
      setSpeaking(false);
    };
    utterance.lang = 'zh-CN';
    utterance.onend = finish;
    utterance.onerror = event => {
      if (pending.current === utterance && event.error !== 'interrupted' && event.error !== 'canceled') {
        setMessage('朗读暂时无法进行。');
      }
      finish();
    };
    pending.current = utterance;
    currentSpeech = { utterance, finish };
    setSpeaking(true);
    try { engine.speak(utterance); } catch {
      setMessage('朗读暂时无法进行。');
      finish();
    }
  }

  return <>
    <button type="button" className="dot-companion-button dot-voice-button"
      disabled={!plainText} aria-pressed={speaking} onClick={toggle}>
      {speaking ? <Icon name="stop" /> : <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 10v4h3l4 3V7l-4 3H4Zm10 0a3 3 0 0 1 0 4m2.5-6.5a6.4 6.4 0 0 1 0 9" />
      </svg>}
      {speaking ? '停止朗读' : '朗读'}
    </button>
    {message && <span className="dot-voice-status" role="status">{message}</span>}
  </>;
}
