window.APP_DATA.syllabus=Object.fromEntries(window.APP_DATA.modules.map(m=>[m.id,{
  topics:m.points.map(p=>p.title).join('、'),requirements:'用具体例子解释概念，并通过练习核对判断。'
}]));
