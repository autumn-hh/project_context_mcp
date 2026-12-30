import {createHash} from 'node:crypto';
import type {SqliteDatabase} from '../storage/database.js';
import {captureSourceBaseline,fileKey,type ExpectedDeliveries,type SourceBaseline} from './delivery-evidence.js';

export function evidence(db:SqliteDatabase,id:string) {
  const row=db.prepare('SELECT * FROM native_instruction_evidence WHERE instruction_id=?').get(id) as
    {targets:string,baseline:string,commands:string,repair:number}|undefined;
  return {targets:JSON.parse(row?.targets??'[]') as ExpectedDeliveries,
    baseline:JSON.parse(row?.baseline??'{}') as SourceBaseline,
    commands:new Set<string>(JSON.parse(row?.commands??'[]')), repair:!!row?.repair};
}

export function beginEvidence(db:SqliteDatabase,id:string,taskId:string,resume:boolean) {
  db.prepare('INSERT OR IGNORE INTO native_instruction_evidence(instruction_id) VALUES (?)').run(id);
  if(resume){
    const previous=db.prepare(`SELECT i.id FROM task_session_deliveries d JOIN task_instructions i ON i.id=d.instruction_id
      WHERE i.task_id=? AND i.id<>? ORDER BY d.sequence DESC LIMIT 1`).pluck().get(taskId,id) as string|undefined;
    if(previous){
      const prior=evidence(db,previous);
      db.prepare('UPDATE native_instruction_evidence SET baseline=?,repair=? WHERE instruction_id=?')
        .run(JSON.stringify(prior.baseline),Number(prior.repair),id);
    }
  }
  return evidence(db,id);
}

export function registerPaths(db:SqliteDatabase,taskId:string,root:string,targets:ExpectedDeliveries) {
  const id=db.prepare("SELECT d.instruction_id FROM task_session_deliveries d JOIN task_instructions i ON i.id=d.instruction_id WHERE i.task_id=? AND d.state IN ('started','reserved','unknown') ORDER BY d.sequence DESC LIMIT 1").pluck().get(taskId) as string|undefined;
  if(!id)return;
  const {baseline}=evidence(db,id);
  const paths=targets.flatMap(t=> (t.kind==='source'||t.kind==='deleted')&&!Object.hasOwn(baseline,fileKey(t.path))?[t.path]:[]);
  if(paths.length)db.prepare('UPDATE native_instruction_evidence SET baseline=? WHERE instruction_id=?')
    .run(JSON.stringify({...baseline,...captureSourceBaseline(root,paths)}),id);
}

export const commandDigest=(command:string)=>createHash('sha256').update(command.trim()).digest('hex');
export function recordCommands(db:SqliteDatabase,id:string,items:{command:string,exitCode:number|null}[]){
  const passed=new Set<string>();
  for(const {command,exitCode} of items){
    // Only unwrap a complete shell invocation. A subcommand has no independent exit status.
    const body=command.trim().match(/^(?:"[^"\r\n]*[\\/])?(?:pwsh|powershell|bash|sh)(?:\.exe)?"?\s+(?:-NoProfile\s+)?(?:-Command|-lc|-c)\s+(["'])([\s\S]+)\1$/i)?.[2];
    for(const key of [command,body])if(key){
      if(exitCode===0)passed.add(commandDigest(key));else passed.delete(commandDigest(key));
    }
  }
  db.prepare('UPDATE native_instruction_evidence SET commands=? WHERE instruction_id=?').run(JSON.stringify([...passed]),id);
}
