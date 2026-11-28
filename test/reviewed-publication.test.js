const test = require('node:test');
const assert = require('node:assert/strict');
const { preparePublication } = require('../scripts/editorial/reviewed-publication');
const input = () => ({ slug: 'aws-python-guide', category: 'technology', eventDate: '2026-11-10',
  sources: ['https://docs.aws.amazon.com/a', 'https://docs.python.org/3/'],
  es: { title: 'Reintentos con Python en AWS', markdown: 'Respuesta concreta.\n\n## Aplicación\n\nUn ejemplo verificable.' },
  en: { title: 'Python retries on AWS', markdown: 'A concrete answer.\n\n## Application\n\nA verifiable example.' },
  seo: { es: { description: 'Cómo evaluar los reintentos de Python en AWS y comprobar sus efectos en una aplicación.' },
    en: { description: 'How to evaluate Python retries on AWS and verify their effects in an application.' } },
  review: { passed: true, intent: 'Python AWS reliability', checkedAt: '2026-11-28T18:00:00Z' }, expectedVersion: 1 });
const existing = { pk: 'DRAFT#aws-python-guide', origin: 'desktop', status: 'draft', version: 1, fingerprint: 'original-ingestion' };
test('publishes reviewed evergreen content without changing event date or ingestion identity', () => {
  const result = preparePublication(input(), existing, new Date('2026-11-28T19:00:00Z'));
  assert.equal(result.draft.status, 'published');
  assert.equal(result.draft.eventDate, '2026-11-10');
  assert.equal(result.draft.fingerprint, 'original-ingestion');
  assert.equal(result.draft.origin, 'desktop');
  assert.equal(result.article.subtitle, input().seo.es.description);
  assert.equal(result.article.editorial.dateModified, '2026-11-28T19:00:00.000Z');
});
test('refuses test content, missing review and stale editor revisions', () => {
  assert.throws(() => preparePublication({ ...input(), tags: ['test'] }, existing), /private|test/i);
  assert.throws(() => preparePublication({ ...input(), review: undefined }, existing), /review/i);
  assert.throws(() => preparePublication(input(), { ...existing, version: 2 }), /changed|version/i);
});
test('retry of an identical publication is idempotent and preserves publication date', () => {
  const first = preparePublication(input(), existing, new Date('2026-11-28T19:00:00Z'));
  const retry = preparePublication(input(), first.draft, new Date('2026-11-29T19:00:00Z'));
  assert.equal(retry.unchanged, true);
  assert.equal(retry.draft.publishedAt, first.draft.publishedAt);
});
test('does not mistake a later editor change for an identical retry', () => {
  const first = preparePublication(input(), existing);
  const edited = { ...first.draft, version: 4, es: { ...first.draft.es, title: 'A later editorial title' } };
  assert.throws(() => preparePublication(input(), edited), /changed|version/i);
});
test('does not revive rejected or withdrawn articles through the scheduled workflow', () => {
  assert.throws(() => preparePublication(input(), { ...existing, status: 'withdrawn' }), /withdrawn|rejected/i);
});
test('DynamoDB map ordering does not turn an identical retry into a conflict', () => {
  const first = preparePublication(input(), existing);
  const readBack = { ...first.draft, seo: { en: first.draft.seo.en, es: first.draft.seo.es } };
  assert.equal(preparePublication(input(), readBack).unchanged, true);
});
