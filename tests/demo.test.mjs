import test from 'node:test';
import assert from 'node:assert/strict';
import {loadAppData,createDatabase} from '../lib/db.mjs';
import core from '../js/core.js';
test('Demo paper has complete groups and matches the score matrix',()=>{
 const d=loadAppData(), m=core.scoreMatrix(d.moduleQuotas,d.paper);
 assert.equal(d.questions.length,135);
 assert.equal(d.cases.length,12);
 for(const c of d.cases)assert.equal(c.questionIds.length,5);
 for(const q of d.questions)assert.ok(q.id.startsWith('lab-')&&q.answer.every(a=>q.options.some(o=>o.id===a)));
 for(const [i,mod] of d.modules.entries()){
   const rows=d.questions.filter(q=>q.moduleId===mod.id);
   for (const t of ['single','judgment','multiple'])assert.equal(rows.filter(q=>q.type===t).length,m[t][i]);
   assert.equal(rows.filter(q=>q.type==='case').length,m.casePts[i]);
 }
 const db=createDatabase(':memory:');
 try{assert.equal(db.prepare('select count(*) n from questions').get().n,135)}finally{db.close()}
});
