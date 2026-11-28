const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

function collectMarkup(markup) {
  const ids = new Set();
  const classes = new Set();
  const tags = new Set();
  const attributes = new Map();
  const tagPattern = /<([a-z][\w:-]*)\b([^>]*)>/gi;

  for (const match of markup.matchAll(tagPattern)) {
    tags.add(match[1].toLowerCase());
    const source = match[2];
    const attributePattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    for (const attribute of source.matchAll(attributePattern)) {
      const name = attribute[1].toLowerCase();
      const value = attribute[2] ?? attribute[3] ?? attribute[4];
      if (!attributes.has(name)) attributes.set(name, new Set());
      if (value !== undefined) attributes.get(name).add(value);
      if (name === 'id' && value) ids.add(value);
      if (name === 'class' && value) value.split(/\s+/).filter(Boolean).forEach((item) => classes.add(item));
    }
  }
  return { ids, classes, tags, attributes };
}

function addGeneratedMarkupTargets(targets, source) {
  const markupAttributePattern = /\b(id|class|data-[\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  for (const match of source.matchAll(markupAttributePattern)) {
    const name = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? '';
    if (!targets.attributes.has(name)) targets.attributes.set(name, new Set());
    if (!value.includes('${')) targets.attributes.get(name).add(value);
    if (name === 'id' && value && !value.includes('${')) targets.ids.add(value);
    if (name === 'class') value.split(/\s+/).filter(Boolean).forEach((item) => targets.classes.add(item));
  }
  const tagPattern = /<\/?([a-z][\w:-]*)\b/gi;
  for (const match of source.matchAll(tagPattern)) targets.tags.add(match[1].toLowerCase());
}

function getSelectors(source) {
  const selectors = [];
  const selectorCall = /(?:\$\$?|\b[\w$]+(?:\?\.)?\.querySelector(?:All)?)\(\s*(["'`])([^"'`]+)\1\s*\)/g;
  for (const match of source.matchAll(selectorCall)) selectors.push(match[2]);
  const byId = /\bgetElementById\(\s*(["'])([^"']+)\1\s*\)/g;
  for (const match of source.matchAll(byId)) selectors.push(`#${match[2]}`);
  return [...new Set(selectors)];
}

function checkSelector(selector, targets) {
  const missing = [];
  for (const match of selector.matchAll(/#([a-z_][\w-]*)/gi)) {
    if (!targets.ids.has(match[1])) missing.push(`#${match[1]}`);
  }
  for (const match of selector.matchAll(/\.([a-z_][\w-]*)/gi)) {
    if (!targets.classes.has(match[1])) missing.push(`.${match[1]}`);
  }
  const tag = selector.match(/^\s*([a-z][\w:-]*)/i)?.[1]?.toLowerCase();
  if (tag && !targets.tags.has(tag)) missing.push(`<${tag}>`);
  const attributePattern = /\[\s*([a-z_][\w:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\s*\]/gi;
  for (const match of selector.matchAll(attributePattern)) {
    const name = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? match[4];
    const values = targets.attributes.get(name);
    if (!values || (value !== undefined && !values.has(value))) {
      missing.push(value === undefined ? `[${name}]` : `[${name}="${value}"]`);
    }
  }
  return missing;
}

const targets = collectMarkup(html);
addGeneratedMarkupTargets(targets, app);
const selectors = getSelectors(app);
const misses = [];
let dynamicSelectorCount = 0;
for (const selector of selectors) {
  if (selector.includes('${')) {
    dynamicSelectorCount += 1;
    continue;
  }
  for (const missing of checkSelector(selector, targets)) misses.push(`${selector}: ${missing}`);
}

if (misses.length) {
  console.error(`DOM contract failed (${misses.length} missing selector target${misses.length === 1 ? '' : 's'}):`);
  for (const miss of misses) console.error(`- ${miss}`);
  process.exitCode = 1;
} else {
  console.log(`DOM contract OK: ${selectors.length} literal selectors checked; ${dynamicSelectorCount} dynamic selector skipped.`);
}
