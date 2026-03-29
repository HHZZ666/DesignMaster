const fs = require('fs');
const vm = require('vm');

const html = fs.readFileSync('index.html', 'utf8');
const script = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));

function makeEl() {
  return {
    style: {},
    className: '',
    innerHTML: '',
    dataset: {},
    value: '',
    textContent: '',
    clientWidth: 1600,
    clientHeight: 900,
    offsetWidth: 300,
    offsetHeight: 200,
    appendChild() {},
    remove() {},
    querySelector() { return makeEl(); },
    querySelectorAll() { return []; },
    addEventListener() {},
    classList: { add() {}, remove() {}, toggle() { return false; }, contains() { return false; } },
  };
}

const sandbox = {
  console,
  setTimeout: (fn) => { if (typeof fn === 'function') fn(); return 0; },
  clearTimeout() {},
  setInterval() { return 0; },
  clearInterval() {},
  confirm: () => true,
  alert() {},
  Blob: function Blob(parts, opts) { this.parts = parts; this.opts = opts; },
  URL: { createObjectURL: () => 'blob:mock' },
  AbortSignal,
  navigator: { clipboard: { writeText: async () => {} } },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  html2canvas: async () => ({ toDataURL: () => 'data:image/png;base64,AAA' }),
  fetch: async () => ({ ok: true, json: async () => ({}), text: async () => '', body: { getReader() { return { read: async () => ({ done: true, value: null }) }; } } }),
  window: null,
  document: {
    getElementById() { return makeEl(); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement() { return makeEl(); },
    createElementNS() { return makeEl(); },
    addEventListener() {},
    elementsFromPoint() { return []; },
    body: makeEl(),
  },
};
sandbox.window = sandbox;
sandbox.window.addEventListener = () => {};
vm.createContext(sandbox);
vm.runInContext(script, sandbox);

const migrateImportedState = sandbox.migrateImportedState;
if (typeof migrateImportedState !== 'function') {
  throw new Error('migrateImportedState not available');
}

const legacy = {
  v: '3.0',
  nodes: {
    n1: { id: 'n1', type: 'input', x: 60, y: 80, prompt: '旧项目' },
    n2: { id: 'n2', type: 'thinking', x: 420, y: 80, master: '安藤忠雄', p1: 'phase1 old', p1Done: true },
    n3: { id: 'n3', type: 'output', x: 780, y: 80, p1: 'phase1 old', p2: 'phase2 old', plan: { title: 'old plan', rooms: [], paths: [] } },
    n4: { id: 'n4', type: 'render', x: 1140, y: 80, images: [] }
  },
  conns: [
    { from: 'n1', to: 'n2' },
    { from: 'n2', to: 'n3' },
    { from: 'n3', to: 'n4' }
  ]
};

const result = migrateImportedState(legacy);
const migrated = result.state;
const planningIds = Object.keys(migrated.nodes).filter((id) => migrated.nodes[id].type === 'planning');
if (planningIds.length < 1) throw new Error('expected migrated planning node');
const pid = planningIds[0];
const hasThinkingToPlanning = migrated.conns.some((c) => c.from === 'n2' && c.to === pid);
const hasPlanningToOutput = migrated.conns.some((c) => c.from === pid && c.to === 'n3');
if (!hasThinkingToPlanning || !hasPlanningToOutput) {
  throw new Error('legacy chain was not migrated to thinking->planning->output');
}
if (migrated.nodes.n4.imgModel !== 'gemini-2.5-flash-image') {
  throw new Error('render defaults not normalized');
}
console.log(JSON.stringify({
  ok: true,
  planningIds,
  report: result.report,
  renderModel: migrated.nodes.n4.imgModel,
}, null, 2));
