import { expect, it } from 'vitest';
import { ReadOverlap, overlapStats } from '../src/monitor/read-overlap.js';

function sample() {
  const scanner = new ReadOverlap();
  const files = [{path:'src/private.ts',excerpt:{startLine:3,endLine:4,content:'abcd\nsecret'}}];
  scanner.observe({type:'custom_tool_call',name:'exec',input:'tools.mcp__project_context__project_context({})',call_id:'context'});
  scanner.observe({type:'custom_tool_call_output',call_id:'context',output:[{text:'Script completed'},{text:JSON.stringify({files})}]});
  return scanner;
}
function read(scanner:ReadOverlap, cmd:string, output:string, exit_code=0) {
  scanner.observe({type:'function_call',name:'exec_command',call_id:'read',arguments:JSON.stringify({cmd})});
  scanner.observe({type:'function_call_output',call_id:'read',output:JSON.stringify({output,exit_code})});
}
it('matches only exact path, content and source line with explicit success',()=>{
  const s = sample();
  read(s,'Get-Content src/private.ts | Select-Object -Index (2..4)','abcd\r\nsecret\r\nnew\r\n');
  read(s,'Get-Content src/private.ts | Select-Object -Skip 2 -First 2','abcd\nchanged');
  read(s,'cat src/private.ts','abcd\nsecret');
  read(s,'cat src/other.ts','a\nb\nabcd\nsecret');
  expect(s.stats).toMatchObject({verifiedReads:4,unknownReads:0,excerptReads:2,readLines:11,overlapLines:3,readTokens:15,overlapTokens:4,ranges:4,rankedRanges:3});
  expect(JSON.stringify(s)).not.toMatch(/secret|private/);
});
it('keeps ambiguous, failed, edited and truncated reads unknown',()=>{
  const s=sample();
  read(s,'cat src/private.ts','oops',1);
  read(s,'cat src/private.ts','Warning: truncated output');
  read(s,'cat ../src/private.ts','secret');
  read(s,'Get-Content src/private.ts; cat other.ts','secret');
  s.observe({type:'custom_tool_call',call_id:'patch',name:'apply_patch',input:'edit'});
  read(s,'cat src/private.ts','a\nb\nabcd');
  expect(s.stats).toMatchObject({unknownReads:5,ambiguous:2,edited:1,truncated:1,missingOutput:1,verifiedReads:0});
});
it('separates projected paths and repeated range intent from content verification',()=>{
  const s=new ReadOverlap();
  s.observe({type:'custom_tool_call',name:'exec',input:'tools.mcp__project_context__project_context({})',call_id:'ctx'});
  s.observe({type:'custom_tool_call_output',call_id:'ctx',output:[{text:JSON.stringify([[],'Read hits',{},[['src/a.ts',1]]])}]});
  s.observe({type:'custom_tool_call',name:'exec',input:'await eval(load("cmd"))(\x60Get-Content src/a.ts; Get-Content src/b.ts\x60)',call_id:'batch'});
  read(s,'cat src/a.ts','x');
  expect(s.stats).toEqual({...overlapStats(),unknownReads:2,noExcerpt:2,batchedCalls:1,ranges:3,rankedRanges:2,repeatedRanges:1});
});
it('checks projected file objects and literal shell wrappers only with unambiguous output',()=>{
  const s=new ReadOverlap();
  s.observe({type:'custom_tool_call',name:'exec',input:'tools.mcp__project_context__project_context({})',call_id:'ctx'});
  s.observe({type:'custom_tool_call_output',call_id:'ctx',output:[{text:JSON.stringify([{path:'a.ts',excerpt:{startLine:1,endLine:1,content:'abcd'}}])}]});
  const result={text:JSON.stringify({exit_code:0,output:'abcd'})};
  for (const output of [[result],[result,result]]) {
    s.observe({type:'custom_tool_call',name:'exec',input:'await tools.exec_command({cmd:\x60Get-Content a.ts\x60})',call_id:'r'});
    s.observe({type:'custom_tool_call_output',call_id:'r',output});
  }
  expect(s.stats).toMatchObject({verifiedReads:1,overlapLines:1,unknownReads:1,missingOutput:1});
});

it('accepts Codex shell envelope, ignores duplicate and unmatched outputs',()=>{
  const s=sample();
  s.observe({type:'function_call',call_id:'read',name:'exec_command',arguments:'{"cmd":"cat src/private.ts"}'});
  for(const call_id of ['wrong','read','read']) s.observe({type:'function_call_output',call_id,output:'Wall time: 1 seconds\nProcess exited with code 0\nOutput:\na\nb\nabcd'});
  expect(s.stats).toMatchObject({verifiedReads:1,overlapLines:1,unknownReads:0});
});
