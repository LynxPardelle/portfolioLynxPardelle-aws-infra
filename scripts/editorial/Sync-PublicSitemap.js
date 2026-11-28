"use strict";
const { execFileSync } = require('node:child_process');
const { writeFileSync, mkdirSync } = require('node:fs');
const { resolve } = require('node:path');
const { isTestArticle } = require('../../lambda/article-visibility');
const origin = 'https://lynxpardelle.com';
const paths = ['/', '/webs', '/reel', '/book', '/music', '/cv', '/proyectos', '/proyectos/aws', '/proyectos/genai', '/blog'];
const escapeXml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
function buildSitemap(articles) {
  const entries = paths.flatMap(path => [origin + path, origin + '/en' + (path === '/' ? '' : path)]).map(url => `<url><loc>${url}</loc></url>`);
  for (const article of articles) {
    if (article.show === false || isTestArticle(article) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(article.urltitle || '')) continue;
    for (const language of ['es', 'en']) {
      if (language === 'en' && !article.titleEng) continue;
      const url = `${origin}${language === 'en' ? '/en' : ''}/blog/article/${article.urltitle}`;
      const modified = article.editorial?.dateModified || article.create_at;
      const lastmod = modified && Number.isFinite(Date.parse(modified)) ? `<lastmod>${new Date(modified).toISOString()}</lastmod>` : '';
      entries.push(`<url><loc>${escapeXml(url)}</loc>${lastmod}</url>`);
    }
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${[...new Set(entries)].join('\n')}\n</urlset>\n`;
}
async function main() {
  const publish = process.argv.includes('--publish');
  const articles = [];
  let pages = 1;
  for (let page = 1; page <= pages; page++) {
    const response = await fetch(`https://api.lynxpardelle.com/api/article/articles/${page}/100/create_at`, { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`Public API: ${response.status}`);
    const data = await response.json();
    if (data.status !== 'success' || !Array.isArray(data.articles) || !Number.isInteger(data.pages)) throw new Error('Invalid public article inventory.');
    pages = data.pages;
    articles.push(...data.articles);
  }
  if (!articles.length) throw new Error('Refusing to replace the sitemap with an empty article inventory.');
  const folder = resolve(__dirname, '../../../.editorial-outbox/sitemaps');
  mkdirSync(folder, { recursive: true });
  const file = resolve(folder, 'sitemap.xml');
  writeFileSync(file, buildSitemap(articles));
  if (publish) {
    const aws = args => execFileSync('aws', args, { encoding: 'utf8', windowsHide: true }).trim();
    const bundle = aws(['ssm', 'get-parameter', '--region', 'us-east-1', '--name', '/portfolio/prod/frontend/server-bundle-key', '--query', 'Parameter.Value', '--output', 'text']);
    if (!/^frontend\/angular-ssr\/prod\/releases\/[^/]+\/server\/ssr-handler\.zip$/.test(bundle)) throw new Error('Unexpected production release path.');
    const target = `s3://lynx-portfolio/${bundle.replace('/server/ssr-handler.zip', '/browser/sitemap.xml')}`;
    aws(['s3', 'cp', target, resolve(folder, `before-${Date.now()}.xml`)]);
    aws(['s3', 'cp', file, target, '--content-type', 'application/xml; charset=utf-8', '--cache-control', 'public,max-age=300']);
    const distribution = aws(['cloudfront', 'list-distributions', '--query', "DistributionList.Items[?Aliases.Items && contains(Aliases.Items, 'lynxpardelle.com')].Id | [0]", '--output', 'text']);
    if (!/^E[A-Z0-9]+$/.test(distribution)) throw new Error('Production distribution not found.');
    aws(['cloudfront', 'create-invalidation', '--distribution-id', distribution, '--paths', '/sitemap.xml']);
  }
  console.log(`${publish ? 'Published' : 'Generated'} sitemap: ${articles.length} articles, ${file}`);
}
module.exports = { buildSitemap };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
