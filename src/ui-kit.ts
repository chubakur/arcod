// The shared design system for generated component pages: one palette, one
// icon set and one vocabulary of components. check.ts validates a ui screen
// against this catalogue and emit/component-page.ts embeds the same catalogue
// into the page runtime, so the schema and the renderer cannot drift apart.

export type UiPropType = 'string' | 'number' | 'boolean' | 'enum' | 'op' | 'icon' | 'scalar';

export interface UiKitProp {
  type: UiPropType;
  required?: boolean;
  values?: string[];
  default?: string | number | boolean;
}

export interface UiKitComponent {
  children: 'any' | 'fields' | 'none';
  props: Record<string, UiKitProp>;
  description: string;
}

export const UI_KIT_COMPONENTS: Record<string, UiKitComponent> = {
  // Layout
  Stack: {
    children: 'any',
    description: 'вертикальный контейнер',
    props: {
      gap: { type: 'enum', values: ['sm', 'md', 'lg'], default: 'md' },
      align: { type: 'enum', values: ['stretch', 'start', 'center'], default: 'stretch' },
    },
  },
  Row: {
    children: 'any',
    description: 'горизонтальный контейнер',
    props: {
      gap: { type: 'enum', values: ['sm', 'md', 'lg'], default: 'md' },
      wrap: { type: 'boolean', default: true },
      justify: { type: 'enum', values: ['start', 'center', 'between', 'end'], default: 'start' },
      align: { type: 'enum', values: ['center', 'start', 'stretch'], default: 'center' },
    },
  },
  Grid: {
    children: 'any',
    description: 'сетка колонок',
    props: {
      cols: { type: 'number', default: 2 },
      gap: { type: 'enum', values: ['sm', 'md', 'lg'], default: 'md' },
    },
  },
  Card: {
    children: 'any',
    description: 'карточка с заголовком',
    props: {
      title: { type: 'string' },
      subtitle: { type: 'string' },
      icon: { type: 'icon' },
    },
  },
  Section: {
    children: 'any',
    description: 'секция страницы с заголовком',
    props: {
      title: { type: 'string' },
      subtitle: { type: 'string' },
    },
  },
  Divider: { children: 'none', description: 'горизонтальная линия', props: {} },
  // Typography and icons
  Heading: {
    children: 'none',
    description: 'заголовок h1-h4',
    props: {
      text: { type: 'string', required: true },
      level: { type: 'number', default: 2 },
    },
  },
  Text: {
    children: 'none',
    description: 'абзац текста',
    props: {
      text: { type: 'string', required: true },
      tone: { type: 'enum', values: ['default', 'muted', 'danger', 'success', 'accent'], default: 'default' },
    },
  },
  Badge: {
    children: 'none',
    description: 'метка статуса',
    props: {
      text: { type: 'string', required: true },
      tone: { type: 'enum', values: ['default', 'accent', 'success', 'danger', 'warning'], default: 'default' },
    },
  },
  Icon: {
    children: 'none',
    description: 'иконка из встроенного набора',
    props: {
      name: { type: 'icon', required: true },
      size: { type: 'number', default: 20 },
    },
  },
  Link: {
    children: 'none',
    description: 'ссылка',
    props: {
      label: { type: 'string', required: true },
      href: { type: 'string', required: true },
      icon: { type: 'icon' },
    },
  },
  Code: {
    children: 'none',
    description: 'фрагмент кода или JSON',
    props: { text: { type: 'string', required: true } },
  },
  // Form controls
  Input: {
    children: 'none',
    description: 'поле ввода',
    props: {
      name: { type: 'string', required: true },
      label: { type: 'string' },
      type: { type: 'enum', values: ['text', 'password', 'email', 'url', 'number', 'hidden'], default: 'text' },
      placeholder: { type: 'string' },
      value: { type: 'scalar' },
      required: { type: 'boolean', default: false },
    },
  },
  Textarea: {
    children: 'none',
    description: 'многострочное поле',
    props: {
      name: { type: 'string', required: true },
      label: { type: 'string' },
      placeholder: { type: 'string' },
      value: { type: 'scalar' },
      rows: { type: 'number', default: 4 },
      required: { type: 'boolean', default: false },
    },
  },
  Select: {
    children: 'none',
    description: 'выпадающий список; options — value=Label через запятую',
    props: {
      name: { type: 'string', required: true },
      label: { type: 'string' },
      options: { type: 'string', required: true },
      value: { type: 'scalar' },
      required: { type: 'boolean', default: false },
    },
  },
  Checkbox: {
    children: 'none',
    description: 'флажок',
    props: {
      name: { type: 'string', required: true },
      label: { type: 'string', required: true },
      checked: { type: 'boolean', default: false },
    },
  },
  Form: {
    children: 'fields',
    description: 'вызов операции: собирает поля по name и отправляет запрос',
    props: {
      op: { type: 'op', required: true },
      submit: { type: 'string' },
      icon: { type: 'icon' },
      variant: { type: 'enum', values: ['primary', 'ghost'], default: 'primary' },
    },
  },
  // Data-driven blocks
  When: {
    children: 'any',
    description: 'показывает детей, если значение по пути truthy или равно equals',
    props: {
      if: { type: 'string', required: true },
      equals: { type: 'scalar' },
    },
  },
  Each: {
    children: 'any',
    description: 'повторяет детей для каждого элемента массива по пути each',
    props: {
      each: { type: 'string', required: true },
      as: { type: 'string', default: 'item' },
      empty: { type: 'string' },
    },
  },
  Stat: {
    children: 'none',
    description: 'показатель с подписью',
    props: {
      label: { type: 'string', required: true },
      value: { type: 'scalar', required: true },
      hint: { type: 'string' },
    },
  },
  Alert: {
    children: 'none',
    description: 'выделенное сообщение',
    props: {
      text: { type: 'string', required: true },
      tone: { type: 'enum', values: ['info', 'success', 'warning', 'danger'], default: 'info' },
    },
  },
  Empty: {
    children: 'none',
    description: 'пустое состояние',
    props: {
      text: { type: 'string', required: true },
      icon: { type: 'icon' },
    },
  },
};

// Inline SVG path data, drawn as 24x24 stroke icons with currentColor. No
// external files or CDN: the page stays one self-contained HTML document.
export const UI_KIT_ICONS: Record<string, string> = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  'arrow-right': '<path d="M5 12h14M13 6l6 6-6 6"/>',
  'arrow-left': '<path d="M19 12H5M11 18l-6-6 6-6"/>',
  'chevron-right': '<path d="m9 6 6 6-6 6"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  play: '<path d="m6 4 14 8-14 8Z"/>',
  refresh: '<path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 21v-5h5"/><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/>',
  sparkles: '<path d="m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8Z"/><path d="M19 17v4M17 19h4"/>',
  card: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/>',
  alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 15H6L5 6"/><path d="M10 11v6M14 11v6"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.2a1.7 1.7 0 0 0-1.4 1Z"/>',
  home: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1Z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/>',
  mail: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m2 7 10 6 10-6"/>',
  flag: '<path d="M4 22V4M4 4h12l-2 4 2 4H4"/>',
  star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9Z"/>',
};

export const UI_KIT_ICON_NAMES = Object.keys(UI_KIT_ICONS).sort();

export const UI_KIT_CSS = String.raw`
  :root {
    --surface: #ffffff; --surface-2: #f7f8fa; --ink: #111827; --line: #d8dbe0; --muted: #6b7280;
    --accent: #2563eb; --on-accent: #ffffff; --danger: #b91c1c;
    --success: #15803d; --warning: #b45309; --shadow: 0 1px 2px rgba(15, 23, 42, .06);
  }
  :root[data-theme="light"] { color-scheme: light; }
  :root[data-theme="dark"] {
    color-scheme: dark;
    --surface: #0b1020; --surface-2: #141a2c; --ink: #e5e7eb; --line: #2b3245; --muted: #9aa3b2;
    --accent: #6ea8fe; --on-accent: #06122b; --danger: #f87171;
    --success: #4ade80; --warning: #fbbf24; --shadow: none;
  }
  :root[data-theme="auto"] { color-scheme: light dark; }
  @media (prefers-color-scheme: dark) {
    :root[data-theme="auto"] {
      --surface: #0b1020; --surface-2: #141a2c; --ink: #e5e7eb; --line: #2b3245; --muted: #9aa3b2;
      --accent: #6ea8fe; --on-accent: #06122b; --danger: #f87171;
      --success: #4ade80; --warning: #fbbf24; --shadow: none;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--surface); color: var(--ink); font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  .arc-top { display: flex; align-items: center; gap: 16px; max-width: 960px; margin: 0 auto; padding: 16px 20px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
  .arc-brand { font-weight: 650; font-size: 17px; }
  .arc-nav { display: flex; gap: 4px; flex-wrap: wrap; }
  .arc-nav a { color: var(--muted); text-decoration: none; padding: 5px 10px; border-radius: 999px; font-size: 13px; }
  .arc-nav a[aria-current="page"] { color: var(--ink); background: var(--surface-2); }
  .arc-auth { display: flex; gap: 8px; align-items: center; margin-left: auto; }
  .arc-auth[hidden] { display: none; }
  .arc-auth input { width: 180px; }
  .arc-main { max-width: 960px; margin: 0 auto; padding: 28px 20px 64px; }
  .arc-stack { display: flex; flex-direction: column; }
  .arc-stack.gap-sm, .arc-row.gap-sm, .arc-grid.gap-sm { gap: 8px; }
  .arc-stack.gap-md, .arc-row.gap-md, .arc-grid.gap-md { gap: 14px; }
  .arc-stack.gap-lg, .arc-row.gap-lg, .arc-grid.gap-lg { gap: 22px; }
  .arc-stack.align-start { align-items: flex-start; }
  .arc-stack.align-center { align-items: center; }
  .arc-row { display: flex; align-items: center; }
  .arc-row.wrap { flex-wrap: wrap; }
  .arc-row.align-start { align-items: flex-start; }
  .arc-row.align-stretch { align-items: stretch; }
  .arc-row.justify-center { justify-content: center; }
  .arc-row.justify-between { justify-content: space-between; }
  .arc-row.justify-end { justify-content: flex-end; }
  .arc-grid { display: grid; grid-template-columns: repeat(var(--cols, 2), minmax(0, 1fr)); }
  @media (max-width: 640px) { .arc-grid { grid-template-columns: 1fr; } }
  .arc-card { border: 1px solid var(--line); border-radius: 12px; padding: 16px; background: var(--surface); box-shadow: var(--shadow); }
  .arc-card-head { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; }
  .arc-card-head .arc-icon { color: var(--accent); }
  .arc-card-title { font-weight: 600; font-size: 15px; }
  .arc-card-subtitle { color: var(--muted); font-size: 13px; }
  .arc-section { display: flex; flex-direction: column; gap: 10px; }
  .arc-section-head h2 { font-size: 18px; margin: 0; }
  .arc-section-head p { margin: 2px 0 0; color: var(--muted); font-size: 13px; }
  .arc-divider { border: 0; border-top: 1px solid var(--line); width: 100%; margin: 4px 0; }
  .arc-heading { margin: 0; line-height: 1.25; }
  h1.arc-heading { font-size: 26px; }
  h2.arc-heading { font-size: 20px; }
  h3.arc-heading { font-size: 17px; }
  h4.arc-heading { font-size: 15px; }
  .arc-text { margin: 0; }
  .tone-muted { color: var(--muted); }
  .tone-danger { color: var(--danger); }
  .tone-success { color: var(--success); }
  .tone-accent { color: var(--accent); }
  .arc-badge { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; font-weight: 550; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--line); background: var(--surface-2); color: var(--muted); width: fit-content; }
  .arc-badge.tone-accent { color: var(--accent); border-color: var(--accent); }
  .arc-badge.tone-success { color: var(--success); border-color: var(--success); }
  .arc-badge.tone-danger { color: var(--danger); border-color: var(--danger); }
  .arc-badge.tone-warning { color: var(--warning); border-color: var(--warning); }
  .arc-icon { display: inline-flex; width: 1em; height: 1em; flex: 0 0 auto; }
  .arc-icon svg { width: 100%; height: 100%; }
  .arc-link { display: inline-flex; align-items: center; gap: 6px; color: var(--accent); text-decoration: none; }
  .arc-link:hover { text-decoration: underline; }
  .arc-code { margin: 0; padding: 12px; border-radius: 8px; background: var(--surface-2); overflow: auto; font: 12.5px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
  .arc-field { display: grid; gap: 4px; font-size: 13px; color: var(--muted); }
  .arc-field input, .arc-field textarea, .arc-field select { font: inherit; color: var(--ink); padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); width: 100%; }
  .arc-field textarea { min-height: 76px; resize: vertical; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
  .arc-check { display: flex; align-items: center; gap: 8px; font-size: 14px; }
  .arc-check input { width: 16px; height: 16px; }
  .arc-form { display: flex; flex-direction: column; gap: 12px; }
  .arc-form-actions { display: flex; gap: 8px; align-items: center; }
  .arc-btn { display: inline-flex; align-items: center; gap: 6px; font: inherit; font-weight: 550; padding: 8px 14px; border-radius: 8px; border: 1px solid var(--accent); background: var(--accent); color: var(--on-accent); cursor: pointer; }
  .arc-btn.ghost { background: transparent; color: var(--accent); }
  .arc-btn[disabled] { opacity: .55; cursor: progress; }
  .arc-status { font-size: 13px; color: var(--muted); min-height: 1px; }
  .arc-status.bad { color: var(--danger); }
  .arc-stat { display: flex; flex-direction: column; gap: 2px; padding: 12px 14px; border: 1px solid var(--line); border-radius: 10px; }
  .arc-stat .label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
  .arc-stat .value { font-size: 20px; font-weight: 650; }
  .arc-stat .hint { font-size: 12px; color: var(--muted); }
  .arc-alert { padding: 10px 12px; border-radius: 10px; border: 1px solid var(--line); background: var(--surface-2); font-size: 14px; }
  .arc-alert.success { border-color: var(--success); color: var(--success); }
  .arc-alert.warning { border-color: var(--warning); color: var(--warning); }
  .arc-alert.danger { border-color: var(--danger); color: var(--danger); }
  .arc-empty { display: flex; align-items: center; gap: 8px; color: var(--muted); font-size: 14px; padding: 12px 0; }
`;
