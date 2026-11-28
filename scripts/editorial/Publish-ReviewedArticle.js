"use strict";
// Administrative publication under the owner's explicit authorization. Uses IAM,
// not the draft-only ingest credential. The legacy unattended publisher stays off.
const fs = require('node:fs');
const { parseArgs } = require('node:util');
const { DynamoDBClient, GetItemCommand, TransactWriteItemsCommand } = require('@aws-sdk/client-dynamodb');
const { marshall, unmarshall } = require('@aws-sdk/util-dynamodb');
const { preparePublication } = require('./reviewed-publication');
const attrs = item => marshall(item, { removeUndefinedValues: true });

async function main() {
  const { values } = parseArgs({ options: { path: { type: 'string' }, environment: { type: 'string', default: 'prod' },
    publish: { type: 'boolean', default: false }, 'backfill-2026-11-28': { type: 'boolean', default: false } } });
  if (!values.path || !['dev', 'tst', 'prod'].includes(values.environment)) throw new Error('Provide --path and a valid --environment.');
  const input = JSON.parse(fs.readFileSync(values.path, 'utf8').replace(/^\uFEFF/, ''));
  const db = new DynamoDBClient({ region: 'us-east-1', maxAttempts: 3 });
  const table = `portfolio-${values.environment}-editorial-drafts`;
  const result = await db.send(new GetItemCommand({ TableName: table, Key: attrs({ pk: `DRAFT#${input.slug}` }), ConsistentRead: true }));
  const existing = result.Item && unmarshall(result.Item);
  const now = new Date();
  const publication = preparePublication(input, existing, now);
  if (publication.unchanged) { console.log(`Already published: ${input.slug}`); return; }
  // Check source accessibility again immediately before publication. The agent's
  // editorial review is responsible for verifying what each source actually says.
  for (const url of publication.draft.sources) {
    const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`Source unavailable (${response.status}): ${url}`);
  }
  if (!values.publish) { console.log(`Review validated (dry run): ${input.slug}`); return; }
  const backfill = values['backfill-2026-11-28'];
  const approvedBacklog = new Set(['aws-sdk-retry-budgets-2026', 'deepl-cloud-wan-mantenimiento-direct-connect',
    'aws-backup-eks-modificadores-restauracion', 'aws-emulator-agentes-pruebas-fidelidad',
    'salesforce-eks-escalado-senales-independientes', 'aws-appconfig-modelos-prompts-despliegue-gradual',
    'aws-api-portal-inventario-gobierno-endpoints', 'standard-bank-evaluacion-ia-evidencia-revision']);
  if (backfill && (!approvedBacklog.has(input.slug) || !existing || existing.status !== 'draft')) {
    throw new Error('Backfill authorization only covers the eight existing drafts reviewed on 2026-11-28.');
  }
  const condition = existing ? { ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' },
    ExpressionAttributeValues: attrs({ ':v': existing.version }) } : { ConditionExpression: 'attribute_not_exists(pk)' };
  const operations = [
    { Put: { TableName: table, Item: attrs(publication.draft), ...condition } },
    { Put: { TableName: `portfolio-${values.environment}-articles`, Item: attrs(publication.article) } },
    { Put: { TableName: table, Item: attrs({ pk: `REVIEW#${input.slug}#${publication.draft.version}`, before: existing || null,
      reviewedAt: now.toISOString(), fingerprint: publication.draft.reviewedFingerprint, review: input.review,
      authorization: backfill ? 'owner-backfill-2026-11-28' : 'owner-reviewed-editorial-automation' }),
      ConditionExpression: 'attribute_not_exists(pk)' } },
  ];
  if (!backfill && !existing?.publishedAt) {
    const monday = new Date(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City',
      year: 'numeric', month: '2-digit', day: '2-digit' }).format(now));
    monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
    operations.push({ Update: { TableName: table, Key: attrs({ pk: `REVIEWED-WEEK#${monday.toISOString().slice(0, 10)}` }),
      UpdateExpression: 'ADD #n :one', ConditionExpression: 'attribute_not_exists(#n) OR #n < :max',
      ExpressionAttributeNames: { '#n': 'count' }, ExpressionAttributeValues: attrs({ ':one': 1, ':max': 3 }) } });
  }
  await db.send(new TransactWriteItemsCommand({ TransactItems: operations }));
  console.log(`Published: ${input.slug} (revision ${publication.draft.version})`);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
