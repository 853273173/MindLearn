const [action, id] = process.argv.slice(2);
if (action !== 'list' && (action !== 'generate' || !/^[-\w]+$/.test(id ?? ''))) {
  throw new Error('用法：atlas.mjs list | generate <节点 ID>');
}
const headers = process.env.ATLAS_ACCESS_KEY
  ? { Authorization: `Bearer ${process.env.ATLAS_ACCESS_KEY}` }
  : {};
const response = await fetch(
  new URL(action === 'list' ? '/api/graph' : `/api/topics/${id}/generate`,
    process.env.ATLAS_URL || 'http://127.0.0.1:4317'),
  { method: action === 'list' ? 'GET' : 'POST', headers },
);
const result = await response.json();
if (!response.ok) throw new Error(result.message || `HTTP ${response.status}`);
console.log(JSON.stringify(action === 'list' ? result.nodes.filter((node) => node.kind === 'topic') : result, null, 2));
