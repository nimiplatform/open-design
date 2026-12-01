export const OPEN_DESIGN_INTEGRATION = 'io.github.nimiplatform.open-design.workspace.v1';
export const DESIGN_CHUNK_BYTES = 64 * 1024;
export const DESIGN_OPERATIONS = {
  projects: 'design.projects.list', create: 'design.projects.create',
  messages: 'design.messages.list', files: 'design.files.list', read: 'design.files.read',
  submit: 'design.runs.submit', status: 'design.runs.status', stop: 'design.runs.stop',
} as const;

export const DESIGN_MEDIA_SLOTS = {
  image: { id: 'image.generate', label: 'Nimi', hint: 'Image', provider: 'nimi', caps: ['t2i', 'i2i'], default: true },
  video: { id: 'video.generate', label: 'Nimi', hint: 'Video', provider: 'nimi', caps: ['t2v', 'i2v'], default: true },
  speech: { id: 'audio.synthesize', label: 'Nimi', hint: 'Speech', provider: 'nimi', caps: ['tts'], default: true },
  music: { id: 'music.generate', label: 'Nimi', hint: 'Music', provider: 'nimi', caps: ['music'], default: true },
  sfx: { id: 'audio.sound_effect.generate', label: 'Nimi', hint: 'Sound effects', provider: 'nimi', caps: ['sfx'], default: true },
} satisfies Record<string, { id: string; label: string; hint: string; provider: 'nimi'; caps: string[]; default: boolean }>;
