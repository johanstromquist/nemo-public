import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
const kitDir=path.dirname(fileURLToPath(import.meta.url));
const repo=path.resolve(kitDir,"../../../..");
const dist=path.join(repo,"dist");
const { NemoRunner }=await import(pathToFileURL(path.join(dist,"runner.js")).href);
const { NemoDashboard }=await import(pathToFileURL(path.join(dist,"dashboard.js")).href);
const { callLocalService }=await import(pathToFileURL(path.join(dist,"ipc.js")).href);
const { parseNemoInboundMessage }=await import(pathToFileURL(path.join(dist,"message-marker.js")).href);
const root=path.resolve(process.env.NEMO_VIDEO_WORK_DIR??"/tmp/nemo-instruction-video-work");
const firstRun=process.env.NEMO_VIDEO_FIRST_RUN==="1";
export const workspace=path.join(root,"Sample Project");
const workspaceTargetPath=path.join(workspace,"Workspace Target");
const dataDirectory=path.join(root,"data");
await mkdir(workspace,{recursive:true});
await mkdir(workspaceTargetPath,{recursive:true});
export const workspaceTarget=await realpath(workspaceTargetPath);
const histories=new Map();
const wait = ms=>new Promise(resolve=>setTimeout(resolve,ms));
let runner;
function adapter(provider) {
  const sessions=new Map();
  return {
    provider,
    accountStatus:async()=>({installed:true,signedIn:true}),
    listModels:async()=>provider==="claude"
      ? {defaultModel:"claude-sonnet-4-6",models:[{value:"claude-sonnet-4-6",displayName:"Claude Sonnet 4.6",supportedEffortLevels:["low","medium","high"]},{value:"claude-haiku-4-5",displayName:"Claude Haiku 4.5",supportedEffortLevels:["low","medium","high"]}]}
      : provider==="antigravity"
        ? {defaultModel:"gemini-4-neon-high",models:[{value:"gemini-4-neon-high",displayName:"Gemini 4 Neon High"}]}
        : {defaultModel:"gpt-6-luna",models:[{value:"gpt-6-luna",displayName:"GPT-6 Luna",supportedEffortLevels:["low","medium","high","xhigh","max"]},{value:"gpt-6.2-sol",displayName:"GPT-6.2 Sol",supportedEffortLevels:["low","medium","high"]}]},
    hasLiveSession:id=>sessions.has(id),
    transcriptPath:async(_id,sessionId)=>path.join(root,sessionId+".jsonl"),
    async close(){sessions.clear();},
    async stop(id){sessions.delete(id);},
    async openSession(options,_status,onModel) {
      const sessionId=options.conversationId??randomUUID();
      sessions.set(options.agentId,{...options,sessionId});
      onModel?.(options.model);
      return "idle";
    },
    async readHistoryPage(sessionId,_workspace,cursor,limit){
      const rows=histories.get(sessionId)??[];
      const end=cursor?Number(cursor):rows.length;
      const start=Math.max(0,end-limit);
      return {items:rows.slice(start,end),nextCursor:start===0?null:String(start)};
    },
    async submitMessage(id,text,onTool,clientMessageId){
      const session=sessions.get(id);
      const sessionId=session.sessionId;
      const rows=histories.get(sessionId)??[];
      histories.set(sessionId,rows);
      const decoded=parseNemoInboundMessage(text,clientMessageId);
      const push=(role,body,toolCall=null,extra={})=>rows.push({id:randomUUID(),sessionId,role,kind:toolCall?"tool_call":"message",
        text:body,createdAtMs:Date.now(),toolCall,...extra});
      push("user",decoded?.text??text,null,{clientMessageId,...(decoded?{delivery:decoded.marker}:{})});
      const completion=(async()=>{
        await wait(650);
        let body=text.startsWith("This is your startup")?"READY":"The sample task is complete.";
        const tool=async(name,args)=>{
          const call={callId:randomUUID(),name,arguments:args,result:null,status:"running"};
          onTool?.(call);
          await wait(300);
          try{call.result=await callLocalService(session.ipcEndpoint,session.agentToken,id,name,args);call.status="done";}
          catch(error){call.result=error.message;call.status="failed";}
          const done={...call,resultTruncated:false};
          push("assistant","",done);
          onTool?.(done);
          if(call.status==="failed") throw Error(String(call.result));
          return call.result;
        };
        if (text.startsWith("Create a Release Review team")) {
          const team=await tool("create_team",{name:"Release Review"});
          await tool("spawn_agent",{teamId:team.id,name:"Release Lead",role:"lead"});
          body="Release Review is ready, with Release Lead as its team lead.";
        }
        if(text.startsWith("Add a worker called Release Notes")){
          await tool("spawn_agent",{teamId:runner.store.getAgent(id).teamId,name:"Release Notes",role:"worker"});
          body="Release Notes joined the team. I’ll send the checklist task.";
          const worker=runner.store.listAgents().find(agent=>agent.name==="Release Notes");
          await tool("send_message",{recipientId:worker.id,text:"Draft a three-point release checklist."});
        }
        if(text.startsWith("List your team and delegate")){
          await tool("list_agents",{});
          await tool("send_message",{recipientId:"worker",text:"Check whether CHANGELOG.md includes the latest release.",expectsResult:true});
          body="I sent the changelog check to Docs Worker.";
        }
        if(decoded?.text?.includes("Check whether CHANGELOG.md")) {
          await tool("report_result",{result:"CHANGELOG.md includes the latest release."});
          body="I checked the changelog and sent the result to Docs Lead.";
        }
        if(text.startsWith("Create and publish")){
          const output=path.join(workspace,"release-checklist.csv");
          await writeFile(output,"Task,Status\nUpdate changelog,Done\nCheck release links,Done\nPublish release,Pending\n");
          await tool("publish_artefact",{path:output});
          body="I published release-checklist.csv. Open Artefacts to preview it.";
        }
        if(text.startsWith("Show the release summary")){
          if(rows.length<108) for(let n=0;n<110;n++) push("assistant",`Release log entry ${n+1}`);
          await tool("list_agents",{});
          body="## Release summary\n\n| Check | Result |\n| --- | --- |\n| Changelog | Ready |\n| Links | Checked |";
        }
        if(text.startsWith("Read Docs Worker's native history")){
          await tool("read_agent_history",{agentId:"worker"});
          body="I read one page of Docs Worker’s saved conversation.";
        }
        if(text.startsWith("Continue after the checkpoint")) body="The same seat is ready for its next task after the checkpoint.";
        if(text.startsWith("Rotate Archive Worker")){
          await tool("archive_history",{agentId:"archive-worker"});
          body="Archive Worker’s native session is active again.";
        }
        if(text.startsWith("Find the pre-checkpoint detail")){
          const folder=path.join(dataDirectory,"transcript-archives",id,provider,sessionId);
          const archives=await readdir(folder);
          const content=await Promise.all(archives.filter(file=>file.endsWith(".jsonl")).map(file=>readFile(path.join(folder,file),"utf8")));
          body=content.some(entry=>entry.includes("Release codename: Lantern"))?"I found the archived detail: the release codename was Lantern.":"The archived detail was unavailable.";
        }
        if(provider==="antigravity" && text.startsWith("Tell me what usage details")) {
          body="Antigravity does not report token usage through its CLI.";
        }
        push("assistant",body);
        return {turnId:clientMessageId,conversationId:sessionId,text:body,
          usage:provider==="antigravity"?null:{input:1234,output:148,cacheRead:816,cacheWrite:224},
          plan:provider==="antigravity"?null
            : {available:false,reason:"Provider did not report plan limits",status:null,utilizationPercent:null,updatedAt:null,windows:[]},
          guardEvidence:{evaluations:0,denials:0,failures:0},exitCode:0,reportedModel:session.model,clientMessageIds:[clientMessageId]};
      })();
      return {clientMessageId,nativeSessionId:sessionId,completion};
    }
  };
}
runner=new NemoRunner({dataDirectory,runtimes:{codex:adapter("codex"),claude:adapter("claude"),antigravity:adapter("antigravity")},
  prepareRuntimeConfig:async(_agent,_data,ipcEndpoint,agentToken)=>({ipcEndpoint,agentToken})});
if(!firstRun){
  runner.store.setProjectRoot(workspace);
  for(const key of ["nemo-control","team-lead","default-worker"]) runner.store.updateBuiltinRole({
    key,claudeModel:"claude-sonnet-4-6",codexModel:"gpt-6-luna",providerModels:{codex:"gpt-6-luna",antigravity:"gemini-4-neon-high"},defaultProvider:"claude",instructions:""
  });
}
const base={provider:"codex",workspace,permissionProfile:"command",model:"gpt-6-luna"};
if(!firstRun)runner.store.createAgent({...base,id:"master",name:"Nemo Control",role:"master",teamId:null,providerConversationId:"master-thread"});
const team=runner.store.createTeam("docs","Docs Review");
runner.store.createTeamLead({...base,id:"lead",name:"Docs Lead",role:"lead",teamId:team.id,providerConversationId:"lead-thread"});
runner.store.createAgent({...base,id:"worker",name:"Docs Worker",role:"worker",teamId:team.id,providerConversationId:"worker-thread"});
runner.store.createAgent({...base,id:"readonly-worker",name:"Read-only Worker",role:"worker",teamId:team.id,permissionProfile:"read-only",providerConversationId:"readonly-thread"});
runner.store.createAgent({...base,id:"archive-worker",name:"Archive Worker",role:"worker",teamId:team.id,providerConversationId:"archive-thread"});
runner.store.createAgent({...base,id:"usage-worker",name:"Usage Worker",role:"worker",teamId:team.id,provider:"antigravity",model:"gemini-4-neon-high",providerConversationId:"usage-thread"});
const timestamp="2026-12-03T00:00:00.000Z";
const nativeRows=[
  {timestamp,type:"session_meta",payload:{id:"archive-thread"}},
  {timestamp,type:"turn_context",payload:{}},
  {timestamp,type:"response_item",payload:{type:"message",role:"user",content:[{type:"input_text",text:"Release codename: Lantern"}]}},
  {timestamp,type:"compacted",payload:{}},
  {timestamp,type:"event_msg",payload:{type:"ContextCompaction",id:"archive-checkpoint"}}
];
await writeFile(root+"/archive-thread.jsonl",nativeRows.map(row=>JSON.stringify(row)+"\n").join(""));
histories.set("archive-thread",[{id:"fixture-checkpoint",sessionId:"archive-thread",role:"system",kind:"message",
  text:"Context compacted",createdAtMs:Date.now(),toolCall:null}]);
await runner.start();
const app=new NemoDashboard(runner,0,{workspace,permissionProfile:"command",prompt:""});
await app.start();
export { app, runner };
