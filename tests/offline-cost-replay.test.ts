import { expect, it } from 'vitest';
import { pairedReport } from '../scripts/offline-cost-replay.js';

it('pairs only same-case top ten hits for payload comparison and never claims actual savings', () => {
  const keyword = {paths:['private.ts'],tokens:150};
  const compact = {paths:['private.ts'],tokens:100};
  const report = pairedReport([
    {expected:'private.ts',keyword,compact},
    {expected:'private.ts',keyword:{paths:[],tokens:1},compact},
    {expected:'private.ts',keyword,compact:{paths:[...Array(10).fill('other'),'private.ts'],tokens:60}},
  ]);
  expect(report).toMatchObject({cases:3,bothHitAt10:1,measuredSavings:null,
    keyword:{hits:2,pairedHitMeanEstimatedResultTokens:150},compact:{hits:2,pairedHitMeanEstimatedResultTokens:100}});
  expect(JSON.stringify(report)).not.toContain('private.ts');
  expect(pairedReport([]).keyword).toEqual({hits:0,hitRateAt10:null,meanEstimatedResultTokens:null,
    pairedHitMeanEstimatedResultTokens:null});
});
