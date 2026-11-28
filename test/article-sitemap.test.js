const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSitemap } = require('../scripts/editorial/Sync-PublicSitemap');
test('sitemap contains both languages and dates but never private samples', () => {
  const xml = buildSitemap([
    { urltitle: 'aws-python', titleEng: 'AWS Python', create_at: '2026-11-28T18:00:00Z' },
    { urltitle: 'private-test', titleEng: 'Private', editorial: { category: 'test' } },
    { urltitle: 'withdrawn', show: false },
  ]);
  assert.ok(xml.includes('https://lynxpardelle.com/blog/article/aws-python'));
  assert.ok(xml.includes('https://lynxpardelle.com/en/blog/article/aws-python'));
  assert.ok(xml.includes('<lastmod>2026-11-28T18:00:00.000Z</lastmod>'));
  assert.ok(!xml.includes('private-test'));
  assert.ok(!xml.includes('withdrawn'));
});
