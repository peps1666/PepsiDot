import Database from 'better-sqlite3';
import { load } from 'sqlite-vec';
import { expect, test } from 'vitest';

test('SQLite 原生探针：1000 条中文文本的 trigram BM25 / 向量检索', () => {
  const db = new Database(':memory:');
  try {
    load(db);
    db.exec(`
      CREATE VIRTUAL TABLE docs USING fts5(body, tokenize = 'trigram');
      CREATE VIRTUAL TABLE vectors USING vec0(embedding float[4]);
    `);
    const insertText = db.prepare('INSERT INTO docs (rowid, body) VALUES (?, ?)');
    const insertVector = db.prepare('INSERT INTO vectors (rowid, embedding) VALUES (?, ?)');
    db.transaction(() => {
      for (let id = 1; id <= 1000; id++) {
        insertText.run(id, id === 726 ? '皮蛋瘦肉粥的制作步骤' : `本地中文检索技术探针第${id}篇`);
        insertVector.run(BigInt(id), JSON.stringify([id / 1000, 0, 0, 1]));
      }
    })();
    const started = performance.now();
    const text = db.prepare("SELECT rowid FROM docs WHERE docs MATCH ? ORDER BY bm25(docs) LIMIT 3").all('皮蛋瘦肉粥');
    const vectors = db.prepare('SELECT rowid FROM vectors WHERE embedding MATCH ? AND k = 3').all('[0.726,0,0,1]');
    const elapsed = performance.now() - started;
    expect(text).toEqual([{ rowid: 726 }]);
    expect(vectors[0]).toEqual({ rowid: 726 });
    console.info(`SQLite trigram + vec0 检索耗时 ${elapsed.toFixed(2)} ms`);
  } finally { db.close(); }
});
