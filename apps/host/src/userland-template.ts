import type { TemplateFile } from './userland-git.ts';

export const STARTER_MAIN = `import { createStackRouter } from '@almighty/stdlib';
import type { Os } from '@almighty/host/userland';

const starterText = [
  'Almighty is running.',
  '',
  'Tap: tell the AI what to build here.',
  'Double-tap: hide this card.',
  'Tap + long-press: menu (Talk to AI, Undo, Exit).',
].join('\\n');

export default function main(os: Os): void {
  const starter = {
    id: 'starter',
    render: () => ({
      textObject: [
        { containerID: 1, containerName: 'starter', xPosition: 0, yPosition: 0, width: 576, height: 288, paddingLength: 12, content: starterText, isEventCapture: 1 },
      ],
    }),
    onTap: () => {
      void os.system.startVoiceChat();
    },
  };
  const router = createStackRouter({ root: starter, render: (screen) => void os.display.show(screen), clock: os.clock });
  os.input.on((ev) => {
    router.handle(ev);
  });
}
`;

export const STARTER_MANIFEST = {
  permissions: ['g2-microphone', 'phone-microphone'],
  whitelist: [] as string[],
  systemMenu: 'auto',
};

export const USER_MD = `# USER.md

Write your preferences here: what you want on your glasses, the language you
use, design choices and the services you connect. The OS never overwrites this
file. Your AI agent reads it before every change.
`;

export const TTS_EXAMPLE = `import type { TtsPlugin } from '@almighty/host/plugins';

const plugin: TtsPlugin = {
  id: 'web-speech',
  synthesize(req) {
    return { format: 'web-speech', text: req.text, lang: req.language ?? 'en-US', rate: req.speed ?? 1 };
  },
};

export default plugin;
`;

export const STT_EXAMPLE = `import type { SttPlugin } from '@almighty/host/plugins';

const plugin: SttPlugin = {
  id: 'openai-compatible',
  async transcribe(audio, opts, ctx) {
    const url = ctx.secrets['STT_URL'] ?? 'http://127.0.0.1:8080/v1/audio/transcriptions';
    const form = new FormData();
    form.append('file', new Blob([audio.wav()], { type: 'audio/wav' }), 'speech.wav');
    form.append('model', ctx.secrets['STT_MODEL'] ?? 'whisper-1');
    if (opts.language) form.append('language', opts.language);
    const headers: Record<string, string> = {};
    if (ctx.secrets['STT_API_KEY']) headers['authorization'] = 'Bearer ' + ctx.secrets['STT_API_KEY'];
    const res = await ctx.fetch(url, { method: 'POST', body: form, headers, signal: ctx.signal });
    if (!res.ok) throw new Error('STT HTTP ' + res.status);
    const body = (await res.json()) as { text?: string };
    return body.text ?? '';
  },
};

export default plugin;
`;

export const USERLAND_GITIGNORE = `node_modules/
.almighty/
`;

export function userlandTemplate(): TemplateFile[] {
  return [
    { path: 'main.ts', content: STARTER_MAIN },
    { path: 'manifest.json', content: JSON.stringify(STARTER_MANIFEST, null, 2) + '\n' },
    { path: 'USER.md', content: USER_MD, protect: true },
    { path: 'plugins/tts.ts.example', content: TTS_EXAMPLE },
    { path: 'plugins/stt.ts.example', content: STT_EXAMPLE },
    { path: '.gitignore', content: USERLAND_GITIGNORE },
  ];
}
