// Entirely synthetic. Never load original question files in the public build.
(function(d){
  const single=[5,3,6,12,8,4,2], multi=[1,0,3,4,4,2,1], judge=[3,2,3,5,4,2,1], groups=[2,1,2,3,2,1,1];
  const questions=[], cases=[];
  const projects=['梧桐','薄荷','银杏','海棠','月桂','白兰','紫藤'];
  function add(m,i,type,j,stem,texts,correct,why,caseId){
    const options=texts.map((text,p)=>({id:'ABCDE'[p],text:String(text)}));
    const answer=correct.map(p=>options[p].id);
    const id='lab-'+String(questions.length+1).padStart(3,'0');
    questions.push({id,moduleId:m.id,pointId:m.points[j%m.points.length].id,type,stem,options,answer,
      family:'demo',difficulty:'基础',caseId:caseId||null,source:'独立编写的界面演示',status:'公开',
      correctWhy:why,explanations:Object.fromEntries(options.map(o=>[o.id,why]))});
    return id;
  }
  d.modules.forEach((m,i)=>{
    const name=projects[i]+'图像小组';
    for(let j=0;j<single[i];j++){
      const total=42+i*15+j, used=4+j, count=total-used, pos=(j+i)%5;
      add(m,i,'single',j,name+'收集了 '+total+' 张照片，留出 '+used+' 张独立测试。其余全部训练，训练集有多少张？',
        Array.from({length:5},(_,k)=>count+k-pos),[pos],'总数减去测试集，得到 '+count+' 张。');
    }
    for(let j=0;j<multi[i];j++){
      const n=9+j+i;
      add(m,i,'multiple',j,name+'将 '+(n*2)+' 张图等分为训练集和测试集。哪些描述成立？',
        ['训练集有 '+n+' 张','测试集比训练集多一张','两组数量相等','测试集为空','两组合计 '+n+' 张'],[0,2],'等分后每组各有 '+n+' 张。');
    }
    for(let j=0;j<judge[i];j++){
      const count=21+j*2+i, ok=(j+i)%2===0;
      add(m,i,'judgment',j,name+'核对了 '+count+' 条标签，发现 2 条错误。因此正确标签有 '+(count-(ok?2:1))+' 条。',['正确','错误'],[ok?0:1],'正确数等于总数减 2。');
    }
    for(let g=0;g<groups[i];g++){
      const id='scene-'+i+'-'+g, total=60+i*7+g*3,train=20+g+i,test=10+i;
      const scene={id,title:name+' · 第 '+(g+1)+' 次整理',material:'共有 '+total+' 张，已分配训练集 '+train+' 张、测试集 '+test+' 张，两组无重叠。其余暂时保留。',questionIds:[]};
      const values=[total,train,test,train+test,total-train-test];
      ['总量','训练集容量','测试集容量','已分配数量','保留数量'].forEach((word,j)=>{
        const pos=(i+g+j)%5;
        scene.questionIds.push(add(m,i,'case',j,scene.title+'。'+scene.material+'其中，'+word+'是多少张？',
          Array.from({length:5},(_,k)=>values[j]+k-pos),[pos],'训练集和测试集相加即已分配数量，剩余为保留数量。此处为 '+values[j]+' 张。',id));
      });cases.push(scene);
    }
  });
  Object.assign(d,{questions,cases,bankQuestions:[],sampleQuestions:questions,sampleCases:cases,
    standardQuestions:[],standardCases:cases,questionById:id=>questions.find(q=>q.id===id),caseById:id=>cases.find(c=>c.id===id)});
})(window.APP_DATA);
