'use strict';

// Public release stub — embedding search is disabled.
// The full implementation uses a private vector model; this stub allows
// historicalMemory.js to load cleanly. Historical context retrieval will
// return no results (similarity = 0), which is safe: the agent continues
// without RAG context.

const DIMS = 384;

async function embed() {
  return new Float32Array(DIMS);
}

function cosineSimilarity() {
  return 0;
}

function embeddingToBuffer(emb) {
  return emb ? Buffer.from(emb.buffer) : Buffer.alloc(DIMS * 4);
}

module.exports = { embed, cosineSimilarity, embeddingToBuffer, DIMS };
