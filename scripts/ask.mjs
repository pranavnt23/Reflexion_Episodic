const base='http://localhost:3000/api/ask';
const history=[];
async function ask(q){
  const p=new URLSearchParams({q});
  if(history.length) p.set('history', JSON.stringify(history));
  const res=await fetch(`${base}?${p}`);
  const text=await res.text();
  let answer='',rowCount=null,rows=null,mode=null;
  for(const line of text.split('\n')){
    if(!line.startsWith('data: '))continue;
    const e=JSON.parse(line.slice(6));
    if(e.type==='answer_done')answer=e.answer;
    if(e.type==='done'){rowCount=e.rowCount; rows=(e.rows||[]).length; mode=e.mode||'sql';}
  }
  history.push({role:'user',content:q});
  history.push({role:'assistant',content:answer});
  console.log(`\nUSER: ${q}`);
  console.log(`  [mode=${mode} rowCount=${rowCount} rowsGiven=${rows}]`);
  console.log(`  ANSWER: ${answer}`);
}
await ask('how many properties are there in total and give the breakdown by city and state');
await ask('show all the city breakdown in the response');
