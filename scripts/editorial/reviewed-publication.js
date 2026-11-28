"use strict";
const { createHash } = require('node:crypto');
const { validateDraft, publicArticle } = require('../../lambda/editorial/content');
const { isTestArticle } = require('../../lambda/article-visibility');
const fingerprintOf = (content, seo) => createHash('sha256').update(JSON.stringify({ content,
  seo: { es: { description: seo?.es?.description }, en: { description: seo?.en?.description } } })).digest('hex');

function preparePublication(input, existing, now = new Date()) {
  if (isTestArticle(input) || (existing && isTestArticle(existing))) throw new Error('Test articles remain private.');
  if (existing && !['draft', 'published'].includes(existing.status)) throw new Error('Rejected or withdrawn articles require a separate owner instruction.');
  const content = validateDraft(input, true);
  if (!input.review?.passed || !input.review.intent?.trim() || !Number.isFinite(Date.parse(input.review.checkedAt))) {
    throw new Error('A dated editorial review with a search intent is required.');
  }
  for (const lang of ['es', 'en']) {
    const description = input.seo?.[lang]?.description;
    if (typeof description !== 'string' || description.length < 50 || description.length > 200 || /[<>]/.test(description)) {
      throw new Error('Both languages need a plain-text SEO description of 50–200 characters.');
    }
  }
  const fingerprint = fingerprintOf(content, input.seo);
  const currentFingerprint = existing?.status === 'published' && fingerprintOf(validateDraft(existing, true), existing.seo);
  if (existing?.status === 'published' && existing.reviewedFingerprint === fingerprint && currentFingerprint === fingerprint) {
    return { unchanged: true, draft: existing };
  }
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion !== (existing?.version || 0)) {
    throw new Error('The editor version changed. Read and review the current version first.');
  }
  const date = now.toISOString();
  const draft = { ...existing, ...content, pk: `DRAFT#${content.slug}`, origin: existing?.origin || 'desktop',
    status: 'published', version: input.expectedVersion + 1, publishedAt: existing?.publishedAt || date,
    updatedAt: date, seo: input.seo, review: input.review, reviewedFingerprint: fingerprint };
  const article = publicArticle(draft, date);
  article.subtitle = input.seo.es.description;
  article.subtitleEng = input.seo.en.description;
  article.editorial.dateModified = date;
  return { unchanged: false, draft, article };
}
module.exports = { preparePublication };
