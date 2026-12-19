import test from 'node:test';
import assert from 'node:assert/strict';
import {loadAppData,createDatabase} from '../lib/db.mjs';
import core from '../js/core.js';
test('Demo paper has complete groups and matches the score matrix',()=>{
 const d=loadAppData(), m=core.scoreMatrix(d.moduleQuotas,d.paper);
 assert.equal(d.questions.length,135);
 assert.equal(d.cases.length,12);
 for(const c of d.cases)assert.equal(c.questionIds.length,5);
 const examples=d.questions.filter(q=>q.id.startsWith('sample26-'));
 assert.equal([...examples.map(q=>q.id)].sort().join(','),'sample26-001,sample26-007,sample26-034,sample26-044,sample26-050,sample26-064,sample26-075');
 assert.equal(new Set(examples.map(q=>q.moduleId)).size,7);
 assert.equal(examples.filter(q=>q.type==='single').length,3);
 assert.equal(examples.filter(q=>q.type==='multiple').length,2);
 assert.equal(examples.filter(q=>q.type==='judgment').length,2);
 for(const q of examples)assert.ok(q.source.includes('XZ〔2026〕1279 号')&&q.correctWhy&&Object.keys(q.explanations).length===q.options.length);
 assert.equal(d.questions.filter(q=>q.id.startsWith('lab-')).length,128);
 assert.equal(d.pointEvidenceUnits.length,26);
 assert.equal(d.units.length,54);
 for(const u of d.pointEvidenceUnits)assert.ok(u.explanation.length>80&&(!u.questionId||examples.some(q=>q.id===u.questionId)));
 for(const q of d.questions)assert.ok((q.id.startsWith('lab-')||q.id.startsWith('sample26-'))&&q.answer.every(a=>q.options.some(o=>o.id===a)));
 for(const [i,mod] of d.modules.entries()){
   const rows=d.questions.filter(q=>q.moduleId===mod.id);
   for (const t of ['single','judgment','multiple'])assert.equal(rows.filter(q=>q.type===t).length,m[t][i]);
   assert.equal(rows.filter(q=>q.type==='case').length,m.casePts[i]);
 }
 const db=createDatabase(':memory:');
 try{assert.equal(db.prepare('select count(*) n from questions').get().n,135)}finally{db.close()}
});
