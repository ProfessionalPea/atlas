const test = require('node:test');
const assert = require('node:assert/strict');

const {
  analyzeGameKeywords,
  buildCorpusIndex,
  updateCorpusIndexForDoc
} = require('./KeywordAnalyzer');

test('buildCorpusIndex produces identical keyword scores to full-corpus scan', () => {
  const corpus = [
    {
      package_name: 'com.alpha.truck',
      short_description: 'Drive heavy cargo trucks across mountain roads.',
      description: 'Realistic truck simulator with cargo delivery missions and extreme hill climbing.'
    },
    {
      package_name: 'com.beta.bus',
      short_description: 'Modern city bus coach simulator.',
      description: 'Pick up passengers in busy city streets and mountain highways.'
    },
    {
      package_name: 'com.gamma.puzzle',
      short_description: 'Match colorful blocks and solve brain puzzles.',
      description: 'Relaxing block puzzle challenge with hundreds of handcrafted levels.'
    }
  ];

  const target = corpus[0];
  const fullScan = analyzeGameKeywords({ game: target, corpus, limit: 20 });
  const corpusIndex = buildCorpusIndex(corpus);
  const indexedScan = analyzeGameKeywords({ game: target, corpusIndex, limit: 20 });

  assert.deepEqual(indexedScan, fullScan);
});

test('updateCorpusIndexForDoc updates document frequencies incrementally', () => {
  const initialCorpus = [
    { short_description: 'Desert rally racer', description: 'Extreme desert racing drift' }
  ];
  const index = buildCorpusIndex(initialCorpus);
  assert.equal(index.corpusSize, 1);
  assert.equal(index.wordDF.get('desert'), 1);

  updateCorpusIndexForDoc(index, null, {
    short_description: 'Ocean survival raft',
    description: 'Build raft and survive deep ocean waves'
  });
  assert.equal(index.corpusSize, 2);
  assert.equal(index.wordDF.get('ocean'), 1);

  updateCorpusIndexForDoc(
    index,
    { short_description: 'Ocean survival raft', description: 'Build raft and survive deep ocean waves' },
    { short_description: 'Space colony builder', description: 'Build bases on Mars' }
  );
  assert.equal(index.corpusSize, 2);
  assert.equal(index.wordDF.get('ocean'), undefined);
  assert.equal(index.wordDF.get('colony'), 1);
});
