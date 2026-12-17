// Component page emitter: turns ui screens (a tree of components from
// src/ui-kit.ts) into one self-contained HTML document. The page runtime is
// small and dependency-free: it renders the declared tree, swaps screens on
// the hash, calls the service's operations from Form blocks, and refreshes a
// screen's data on a timer or a websocket invalidation message.
import type { ModuleNode, OpNode, ServiceNode, UiComponent, UiNode } from '../ast.ts';
import { describeOp, routeOfOp, type UiOp } from './ui-ops.ts';
import { UI_KIT_CSS, UI_KIT_ICONS } from '../ui-kit.ts';
import { isGuarded, pickService } from './service.ts';

export interface ComponentPageOptions {
  title?: string;
}

interface JsonBlock {
  name: string;
  props: Record<string, string | number | boolean>;
  children: JsonBlock[];
}

interface JsonScreen {
  name: string;
  title: string;
  data: string | null;
  every: number | null;
  live: string | null;
  blocks: JsonBlock[];
}

const COMPONENT_STRINGS: Record<string, Record<string, string>> = {
  en: {
    submit: 'Submit',
    token: 'Access token',
    tokenPlaceholder: 'Bearer token',
    save: 'Save',
    saved: 'token saved',
    loading: 'Loading…',
    missingField: 'Missing field',
    notFound: 'Screen not found',
  },
  ru: {
    submit: 'Отправить',
    token: 'Токен доступа',
    tokenPlaceholder: 'Bearer-токен',
    save: 'Сохранить',
    saved: 'токен сохранён',
    loading: 'Загрузка…',
    missingField: 'Не заполнено поле',
    notFound: 'Экран не найден',
  },
};

function componentStrings(locale: string | null): Record<string, string> {
  const base = (locale ?? 'en').split('-')[0].toLowerCase();
  return { ...COMPONENT_STRINGS.en, ...(COMPONENT_STRINGS[base] ?? {}), lang: locale ?? 'en' };
}

function blockJson(component: UiComponent): JsonBlock {
  const props: Record<string, string | number | boolean> = {};
  for (const [key, prop] of Object.entries(component.props)) props[key] = prop.value;
  return { name: component.name, props, children: component.children.map(blockJson) };
}

function findOp(mod: ModuleNode, ref: string): OpNode {
  const [serviceName, opName] = ref.split('.');
  const service = mod.services.find((item) => item.name === serviceName);
  const op = service?.contract.find((item) => item.name === opName && item.kind === 'op');
  if (!op) throw new Error('ui screen references unknown operation ' + ref);
  return op;
}

function escapeHtml(value: string): string {
  return value
    .split('&').join('&amp;')
    .split('<').join('&lt;')
    .split('>').join('&gt;')
    .split('"').join('&quot;');
}

function jsonForScript(value: unknown): string {
  return JSON.stringify(value).split('<').join('\\u003c');
}

// One pass over a template: a value inserted for a marker is never rescanned,
// so a label that happens to contain marker text stays author text.
function fillTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/__([A-Z0-9_]+)__/g, (marker, key: string) => {
    return Object.hasOwn(values, key) ? values[key]! : marker;
  });
}

const PAGE = String.raw`<!doctype html>
<html lang="__LANG__" data-theme="__THEME__">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__</title>
<style>
__CSS__
</style>
</head>
<body>
<header class="arc-top">
  <div class="arc-brand">__TITLE__</div>
  <nav id="arc-nav" class="arc-nav" aria-label="Screens"></nav>
  <div class="arc-auth" id="arc-auth" hidden>
    <input id="token" type="password" autocomplete="off" placeholder="__TOKEN_PLACEHOLDER__" aria-label="__TOKEN_LABEL__">
    <button type="button" id="save-token" class="arc-btn ghost">__SAVE__</button>
  </div>
</header>
<main id="app" class="arc-main"><noscript>__NOSCRIPT__</noscript></main>
<script>
(function () {
'use strict';
__RUNTIME__
})();
</script>
</body>
</html>
`;

const RUNTIME = String.raw`
var SCREENS = __SCREENS__;
var OPS = __OPS__;
var ICONS = __ICONS__;
var T = __STRINGS__;
var HAS_AUTH = __HAS_AUTH__;
var TOKEN_KEY = 'arcod.token';

function byId(id) { return document.getElementById(id); }
function t(key, fallback) { return (T && T[key]) || fallback; }

function el(tag, attrs, kids) {
  var node = document.createElement(tag);
  if (attrs) {
    for (var key in attrs) {
      if (!Object.prototype.hasOwnProperty.call(attrs, key)) continue;
      var value = attrs[key];
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'html') node.innerHTML = value;
      else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, String(value));
    }
  }
  appendKids(node, kids);
  return node;
}

function appendKids(node, kids) {
  if (kids === null || kids === undefined) return;
  if (Array.isArray(kids)) {
    for (var i = 0; i < kids.length; i++) appendKids(node, kids[i]);
    return;
  }
  if (kids.nodeType) node.appendChild(kids);
  else node.appendChild(document.createTextNode(String(kids)));
}

function resolve(scope, path) {
  if (!scope || path === null || path === undefined) return undefined;
  path = String(path);
  if (Object.prototype.hasOwnProperty.call(scope, path)) return scope[path];
  var parts = path.split('.');
  var current = scope;
  for (var i = 0; i < parts.length; i++) {
    if (current === null || current === undefined) return undefined;
    current = current[parts[i]];
  }
  return current;
}

function fill(value, scope) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') return String(value);
  return value.replace(/\{\{\s*([A-Za-z0-9_$.]+)\s*\}\}/g, function (_, path) {
    var found = resolve(scope, path);
    return found === null || found === undefined ? '' : String(found);
  });
}

function truthy(value) {
  if (value === null || value === undefined || value === false || value === '' || value === 0) return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function icon(name, size) {
  var pixels = Number(size) || 20;
  var span = el('span', {
    class: 'arc-icon',
    'aria-hidden': 'true',
    style: 'width:' + pixels + 'px;height:' + pixels + 'px',
  });
  if (ICONS[name]) {
    span.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" focusable="false">' + ICONS[name] + '</svg>';
  }
  return span;
}

function parseOptions(text) {
  return String(text || '').split(',').map(function (part) {
    var raw = part.trim();
    if (!raw) return null;
    var eq = raw.indexOf('=');
    return eq < 0
      ? { value: raw, label: raw }
      : { value: raw.slice(0, eq).trim(), label: raw.slice(eq + 1).trim() };
  }).filter(Boolean);
}

function whenHolds(block, scope) {
  var value = resolve(scope, String(block.props['if'] || ''));
  if (Object.prototype.hasOwnProperty.call(block.props, 'equals')) {
    var left = value === null || value === undefined ? '' : String(value);
    return left === fill(block.props.equals, scope);
  }
  return truthy(value);
}

function renderBlocks(blocks, scope, screen) {
  var fragment = document.createDocumentFragment();
  for (var i = 0; i < blocks.length; i++) appendKids(fragment, renderBlock(blocks[i], scope, screen));
  return fragment;
}

function renderBlock(block, scope, screen) {
  var p = block.props || {};
  switch (block.name) {
    case 'Stack': {
      var cls = 'arc-stack gap-' + (p.gap || 'md');
      if (p.align === 'start' || p.align === 'center') cls += ' align-' + p.align;
      var stack = el('div', { class: cls });
      appendKids(stack, renderBlocks(block.children, scope, screen));
      return stack;
    }
    case 'Row': {
      var rowCls = 'arc-row gap-' + (p.gap || 'md');
      if (p.wrap === false) { /* no wrap */ } else rowCls += ' wrap';
      if (p.justify && p.justify !== 'start') rowCls += ' justify-' + p.justify;
      if (p.align === 'start' || p.align === 'stretch') rowCls += ' align-' + p.align;
      var row = el('div', { class: rowCls });
      appendKids(row, renderBlocks(block.children, scope, screen));
      return row;
    }
    case 'Grid': {
      var cols = Math.max(1, Math.min(6, Number(p.cols) || 2));
      var grid = el('div', { class: 'arc-grid gap-' + (p.gap || 'md'), style: '--cols:' + cols });
      appendKids(grid, renderBlocks(block.children, scope, screen));
      return grid;
    }
    case 'Card': {
      var card = el('section', { class: 'arc-card' });
      if (p.title || p.subtitle || p.icon) {
        var head = el('div', { class: 'arc-card-head' });
        if (p.icon) head.appendChild(icon(p.icon, 20));
        var headText = el('div');
        if (p.title) headText.appendChild(el('div', { class: 'arc-card-title', text: fill(p.title, scope) }));
        if (p.subtitle) headText.appendChild(el('div', { class: 'arc-card-subtitle', text: fill(p.subtitle, scope) }));
        head.appendChild(headText);
        card.appendChild(head);
      }
      appendKids(card, renderBlocks(block.children, scope, screen));
      return card;
    }
    case 'Section': {
      var section = el('section', { class: 'arc-section' });
      if (p.title || p.subtitle) {
        var sectionHead = el('div', { class: 'arc-section-head' });
        if (p.title) sectionHead.appendChild(el('h2', { text: fill(p.title, scope) }));
        if (p.subtitle) sectionHead.appendChild(el('p', { text: fill(p.subtitle, scope) }));
        section.appendChild(sectionHead);
      }
      appendKids(section, renderBlocks(block.children, scope, screen));
      return section;
    }
    case 'Divider': return el('hr', { class: 'arc-divider' });
    case 'Heading': {
      var level = Math.max(1, Math.min(6, Number(p.level) || 2));
      return el('h' + level, { class: 'arc-heading', text: fill(p.text, scope) });
    }
    case 'Text': {
      var tone = p.tone && p.tone !== 'default' ? ' tone-' + p.tone : '';
      return el('p', { class: 'arc-text' + tone, text: fill(p.text, scope) });
    }
    case 'Badge': {
      var badgeTone = p.tone && p.tone !== 'default' ? ' tone-' + p.tone : '';
      return el('span', { class: 'arc-badge' + badgeTone, text: fill(p.text, scope) });
    }
    case 'Icon': return icon(p.name, p.size);
    case 'Link': {
      var link = el('a', { class: 'arc-link', href: fill(p.href, scope) });
      if (p.icon) link.appendChild(icon(p.icon, 16));
      link.appendChild(el('span', { text: fill(p.label, scope) }));
      return link;
    }
    case 'Code': return el('pre', { class: 'arc-code' }, el('code', { text: fill(p.text, scope) }));
    case 'Input': {
      var type = p.type || 'text';
      var input = el('input', { type: type, name: p.name, value: fill(p.value === undefined ? '' : p.value, scope) });
      if (p.placeholder) input.placeholder = fill(p.placeholder, scope);
      if (p.required) input.required = true;
      if (type === 'hidden') return input;
      return el('label', { class: 'arc-field' }, [
        el('span', { text: fill(p.label || p.name, scope) }),
        input,
      ]);
    }
    case 'Textarea': {
      var textarea = el('textarea', { name: p.name, rows: Number(p.rows) || 4 });
      if (p.placeholder) textarea.placeholder = fill(p.placeholder, scope);
      if (p.required) textarea.required = true;
      textarea.value = fill(p.value === undefined ? '' : p.value, scope);
      return el('label', { class: 'arc-field' }, [
        el('span', { text: fill(p.label || p.name, scope) }),
        textarea,
      ]);
    }
    case 'Select': {
      var select = el('select', { name: p.name });
      if (p.required) select.required = true;
      var current = p.value === undefined ? null : fill(p.value, scope);
      parseOptions(fill(p.options, scope)).forEach(function (option, index) {
        var node = el('option', { value: option.value, text: option.label });
        if (current === null ? index === 0 : String(option.value) === String(current)) node.selected = true;
        select.appendChild(node);
      });
      return el('label', { class: 'arc-field' }, [
        el('span', { text: fill(p.label || p.name, scope) }),
        select,
      ]);
    }
    case 'Checkbox': {
      var checkbox = el('input', { type: 'checkbox', name: p.name });
      if (p.checked === true || fill(p.checked, scope) === 'true') checkbox.checked = true;
      return el('label', { class: 'arc-check' }, [
        checkbox,
        el('span', { text: fill(p.label, scope) }),
      ]);
    }
    case 'Form': {
      var opRef = String(p.op || '');
      var op = OPS[opRef] || null;
      var form = el('form', { class: 'arc-form' });
      appendKids(form, renderBlocks(block.children, scope, screen));
      var button = el('button', { type: 'submit', class: 'arc-btn' + (p.variant === 'ghost' ? ' ghost' : '') });
      if (p.icon) button.appendChild(icon(p.icon, 18));
      button.appendChild(el('span', { text: fill(p.submit || t('submit', 'Submit'), scope) }));
      var status = el('div', { class: 'arc-status', role: 'status', 'aria-live': 'polite' });
      form.appendChild(el('div', { class: 'arc-form-actions' }, [button]));
      form.appendChild(status);
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        submitForm(form, op, status, button, screen, scope);
      });
      return form;
    }
    case 'When': return whenHolds(block, scope) ? renderBlocks(block.children, scope, screen) : null;
    case 'Each': {
      var list = resolve(scope, String(p.each || ''));
      var alias = String(p.as || 'item');
      if (!Array.isArray(list) || list.length === 0) {
        return p.empty ? el('div', { class: 'arc-empty', text: fill(p.empty, scope) }) : null;
      }
      var each = document.createDocumentFragment();
      list.forEach(function (item, index) {
        var childScope = Object.assign({}, scope);
        childScope[alias] = item;
        childScope.loop = { index: index, first: index === 0, last: index === list.length - 1 };
        appendKids(each, renderBlocks(block.children, childScope, screen));
      });
      return each;
    }
    case 'Stat': {
      var stat = el('div', { class: 'arc-stat' });
      stat.appendChild(el('span', { class: 'label', text: fill(p.label, scope) }));
      stat.appendChild(el('span', { class: 'value', text: fill(p.value, scope) }));
      if (p.hint) stat.appendChild(el('span', { class: 'hint', text: fill(p.hint, scope) }));
      return stat;
    }
    case 'Alert': {
      var alertTone = p.tone && p.tone !== 'info' ? ' ' + p.tone : '';
      return el('div', { class: 'arc-alert' + alertTone, text: fill(p.text, scope) });
    }
    case 'Empty': {
      var empty = el('div', { class: 'arc-empty' });
      if (p.icon) empty.appendChild(icon(p.icon, 18));
      empty.appendChild(el('span', { text: fill(p.text, scope) }));
      return empty;
    }
    default: return null;
  }
}

function errorMessage(data, status) {
  if (data && typeof data === 'object') {
    var value = data.error !== undefined ? data.error : data.message;
    if (value && typeof value === 'object') return value.code || value.message || JSON.stringify(value);
    if (value) return String(value);
  }
  if (typeof data === 'string' && data.trim()) return data.trim();
  return 'HTTP ' + status;
}

function callOp(op, values) {
  var path = op.path;
  var pairs = [];
  var body = {};
  for (var i = 0; i < op.params.length; i++) {
    var param = op.params[i];
    var value = values ? values[param.name] : undefined;
    if (value === undefined || value === null) {
      if (param.where === 'path') throw new Error(t('missingField', 'Missing field') + ': ' + param.name);
      continue;
    }
    if (param.where === 'path') {
      path = path.split(':' + param.name).join(encodeURIComponent(String(value)));
    } else if (param.where === 'query') {
      var shown = typeof value === 'object' ? JSON.stringify(value) : String(value);
      pairs.push(encodeURIComponent(param.name) + '=' + encodeURIComponent(shown));
    } else {
      body[param.name] = value;
    }
  }
  var url = path + (pairs.length ? '?' + pairs.join('&') : '');
  var init = { method: op.method, headers: { accept: 'application/json' } };
  if (op.method !== 'GET' && op.method !== 'HEAD' && op.method !== 'DELETE') {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  if (HAS_AUTH) {
    try {
      var token = localStorage.getItem(TOKEN_KEY);
      if (token) init.headers.authorization = 'Bearer ' + token;
    } catch (error) { /* ignore */ }
  }
  return fetch(url, init).then(function (response) {
    return response.text().then(function (text) {
      var data = null;
      if (text) {
        try { data = JSON.parse(text); } catch (error) { data = text; }
      }
      if (!response.ok) {
        var failure = new Error(errorMessage(data, response.status));
        failure.status = response.status;
        throw failure;
      }
      return data;
    });
  });
}

function collectForm(form, op) {
  var values = {};
  for (var i = 0; i < op.params.length; i++) {
    var param = op.params[i];
    var node = form.querySelector('[name="' + param.name + '"]');
    if (!node) continue;
    var raw = node.type === 'checkbox' ? node.checked : node.value;
    if (raw === '' || raw === null || raw === undefined) continue;
    if (param.kind === 'number') {
      var number = Number(raw);
      values[param.name] = param.integer ? Math.trunc(number) : number;
    } else if (param.kind === 'bool') {
      values[param.name] = (raw === true || raw === 'true' || raw === '1' || raw === 'on');
    } else if (param.kind === 'json') {
      values[param.name] = JSON.parse(String(raw));
    } else {
      values[param.name] = raw;
    }
  }
  return values;
}

function setStatus(node, text, bad) {
  if (!node) return;
  node.textContent = text || '';
  node.className = 'arc-status' + (bad ? ' bad' : '');
}

var state = {
  name: '',
  screen: null,
  query: {},
  scope: {},
  data: null,
  result: null,
  dataError: '',
  timer: null,
  socket: null,
  retryTimer: null,
  retry: 1000,
  version: 0,
};

function parseHash() {
  var raw = String(location.hash || '').replace(/^#\/?/, '');
  var cut = raw.indexOf('?');
  var name = cut < 0 ? raw : raw.slice(0, cut);
  var query = {};
  if (cut >= 0) {
    try {
      new URLSearchParams(raw.slice(cut + 1)).forEach(function (value, key) { query[key] = value; });
    } catch (error) { /* ignore */ }
  }
  if (!name && SCREENS.length > 0) name = SCREENS[0].name;
  return { name: name, query: query };
}

function findScreen(name) {
  for (var i = 0; i < SCREENS.length; i++) if (SCREENS[i].name === name) return SCREENS[i];
  return null;
}

function renderNav() {
  var nav = byId('arc-nav');
  if (!nav) return;
  nav.textContent = '';
  if (SCREENS.length < 2) return;
  SCREENS.forEach(function (screen) {
    var link = el('a', { href: '#/' + screen.name, text: screen.title || screen.name });
    if (screen.name === state.name) link.setAttribute('aria-current', 'page');
    nav.appendChild(link);
  });
}

function render() {
  var app = byId('app');
  if (!app) return;
  app.textContent = '';
  if (!state.screen) {
    app.appendChild(el('div', { class: 'arc-empty', text: t('notFound', 'Screen not found') }));
    return;
  }
  if (state.dataError) app.appendChild(el('div', { class: 'arc-alert danger', text: state.dataError }));
  appendKids(app, renderBlocks(state.screen.blocks, state.scope || {}, state.screen));
}

function teardown() {
  if (state.timer) { clearInterval(state.timer); state.timer = null; }
  if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
  if (state.socket) {
    var old = state.socket;
    state.socket = null;
    old.onopen = null;
    old.onmessage = null;
    old.onclose = null;
    old.onerror = null;
    try { old.close(); } catch (error) { /* ignore */ }
  }
  state.retry = 1000;
}

function loadData() {
  var screen = state.screen;
  if (!screen || !screen.data) return;
  var op = OPS[screen.data];
  if (!op) return;
  var version = state.version;
  var values = {};
  for (var i = 0; i < op.params.length; i++) {
    var param = op.params[i];
    var value = state.query[param.name];
    if (value === undefined) value = resolve(state.scope, param.name);
    if (value !== undefined) values[param.name] = value;
  }
  callOp(op, values).then(function (data) {
    if (version !== state.version) return;
    state.dataError = '';
    state.data = data;
    var root = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    var scope = Object.assign({}, root, { query: state.query, data: data });
    if (state.result !== null) scope.result = state.result;
    state.scope = scope;
    render();
  }).catch(function (error) {
    if (version !== state.version) return;
    state.dataError = String(error && error.message ? error.message : error);
    render();
  });
}

function connectLive(topic) {
  if (typeof WebSocket === 'undefined') return;
  var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  var url = proto + location.host + '/ws' + (topic ? '?topic=' + encodeURIComponent(topic) : '');
  var version = state.version;
  var socket;
  try { socket = new WebSocket(url); } catch (error) { return; }
  state.socket = socket;
  socket.onopen = function () { state.retry = 1000; };
  socket.onmessage = function () {
    if (version !== state.version) return;
    loadData();
  };
  socket.onclose = function () {
    if (version !== state.version) return;
    state.socket = null;
    var delay = state.retry;
    state.retry = Math.min(state.retry * 2, 10000);
    state.retryTimer = setTimeout(function () {
      if (version === state.version && state.screen && state.screen.live) connectLive(topic);
    }, delay);
  };
  socket.onerror = function () { try { socket.close(); } catch (error) { /* ignore */ } };
}

function submitForm(form, op, status, button, screen, scope) {
  if (!op) { setStatus(status, 'No operation', true); return; }
  var values;
  try {
    values = collectForm(form, op);
  } catch (error) {
    setStatus(status, String(error && error.message ? error.message : error), true);
    return;
  }
  button.disabled = true;
  setStatus(status, t('loading', 'Loading…'), false);
  callOp(op, values).then(function (data) {
    button.disabled = false;
    setStatus(status, '', false);
    state.result = data;
    if (screen.data) {
      loadData();
    } else {
      state.scope = Object.assign({}, state.scope, { result: data });
      render();
    }
  }).catch(function (error) {
    button.disabled = false;
    setStatus(status, String(error && error.message ? error.message : error), true);
  });
}

function showRoute(name, query) {
  teardown();
  var screen = findScreen(name);
  state.screen = screen || SCREENS[0];
  state.name = state.screen ? state.screen.name : '';
  state.query = query || {};
  state.data = null;
  state.result = null;
  state.dataError = '';
  state.version += 1;
  state.scope = { query: state.query };
  renderNav();
  render();
  if (!state.screen) return;
  if (state.screen.data) loadData();
  if (state.screen.every) {
    state.timer = setInterval(function () {
      if (state.screen && state.screen.data) loadData();
    }, state.screen.every);
  }
  if (state.screen.live) connectLive(fill(state.screen.live, state.scope));
}

function saveToken() {
  var input = byId('token');
  if (!input) return;
  var value = input.value.trim();
  try {
    if (value) localStorage.setItem(TOKEN_KEY, value);
    else localStorage.removeItem(TOKEN_KEY);
  } catch (error) { /* ignore */ }
  input.value = '';
  input.placeholder = t('saved', 'token saved');
}

if (HAS_AUTH) {
  var authBox = byId('arc-auth');
  if (authBox) authBox.hidden = false;
  var tokenInput = byId('token');
  if (tokenInput) {
    tokenInput.placeholder = t('tokenPlaceholder', 'Bearer token');
    tokenInput.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') { event.preventDefault(); saveToken(); }
    });
  }
  var tokenButton = byId('save-token');
  if (tokenButton) tokenButton.addEventListener('click', saveToken);
}

window.addEventListener('hashchange', function () {
  var route = parseHash();
  showRoute(route.name, route.query);
});

var initial = parseHash();
showRoute(initial.name, initial.query);
`;

export function emitComponentPage(mod: ModuleNode, ui: UiNode, svc: ServiceNode, options: ComponentPageOptions): string {
  const refs = new Set<string>();
  const collectRefs = (component: UiComponent): void => {
    if (component.name === 'Form') {
      const op = component.props.op;
      if (op && typeof op.value === 'string') refs.add(op.value);
    }
    for (const child of component.children) collectRefs(child);
  };
  for (const screen of ui.screens) {
    if (screen.data) refs.add(screen.data);
    for (const block of screen.blocks) collectRefs(block);
  }

  const ops: Record<string, UiOp> = {};
  for (const ref of [...refs].sort()) ops[ref] = describeOp(mod, findOp(mod, ref));

  const screens: JsonScreen[] = ui.screens.map((screen) => ({
    name: screen.name,
    title: screen.title ?? options.title ?? ui.title ?? mod.name,
    data: screen.data,
    every: screen.every,
    live: screen.live,
    blocks: screen.blocks.map(blockJson),
  }));

  const title = options.title ?? ui.title ?? mod.name;
  const locale = ui.locale ?? 'en';
  const theme = ui.theme ?? 'auto';
  const strings = componentStrings(locale);
  const hasAuth = mod.services.some((item) =>
    item.uses.some((use) => use.capability === 'identity' || use.capability.endsWith('.identity')) || isGuarded(item));

  const runtime = fillTemplate(RUNTIME, {
    SCREENS: jsonForScript(screens),
    OPS: jsonForScript(ops),
    ICONS: jsonForScript(UI_KIT_ICONS),
    STRINGS: jsonForScript(strings),
    HAS_AUTH: hasAuth ? 'true' : 'false',
  });

  return fillTemplate(PAGE, {
    LANG: escapeHtml(locale),
    THEME: escapeHtml(theme),
    TITLE: escapeHtml(title),
    CSS: UI_KIT_CSS,
    RUNTIME: runtime,
    TOKEN_PLACEHOLDER: escapeHtml(strings.tokenPlaceholder ?? 'Bearer token'),
    TOKEN_LABEL: escapeHtml(strings.token ?? 'Access token'),
    SAVE: escapeHtml(strings.save ?? 'Save'),
    NOSCRIPT: escapeHtml(title + ' needs JavaScript'),
  });
}
