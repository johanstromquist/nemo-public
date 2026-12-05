import { readFile,writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { launchChromium } from "../playwright.mjs";
const requestedScenes=process.argv.slice(2);
if(requestedScenes.length===0||requestedScenes.includes("setup"))process.env.NEMO_VIDEO_FIRST_RUN="1";
const { app, runner, workspace, workspaceTarget }=await import("./fixture.mjs");
const dir=process.env.NEMO_VIDEO_WORK_DIR??"/tmp/nemo-instruction-video-work";
const browser=await launchChromium({headless:true,args:["--disable-features=MacAppCodeSignClone"]});
const duration={};
const run=async(name,flow,beforeNavigate)=>{
  if(requestedScenes.length>0 && !requestedScenes.includes(name)) return;
  const context=await browser.newContext({viewport:{width:1440,height:900},recordVideo:{dir,size:{width:1440,height:900}}});
  const started=Date.now();
  let video;
  try {
    const p=await context.newPage();video=p.video();p.setDefaultTimeout(7500);
    if(beforeNavigate)await beforeNavigate(p);
    await p.goto(app.url);
    if(name==="setup"&&process.env.NEMO_VIDEO_FIRST_RUN==="1")await p.getByRole("heading",{name:"Provider setup",exact:true}).waitFor();
    else await p.locator("#active-name").getByText("Nemo Control",{exact:true}).waitFor();
    await p.addStyleTag({content:`.film-pointer{position:fixed;z-index:2147483647;width:22px;height:22px;pointer-events:none;border:2px solid #afffdb;border-radius:50%;box-shadow:0 0 0 4px #0f1919a0;transform:translate(-50%,-50%)}.film-pointer.pressed{background:#83ffd2a0}`});
    await p.evaluate(()=>{const c=document.createElement("span");c.className="film-pointer";c.hidden=true;document.body.append(c);
      addEventListener("pointermove",e=>{c.hidden=false;c.style.left=e.clientX+"px";c.style.top=e.clientY+"px";});
      addEventListener("pointerdown",()=>{c.classList.add("pressed");setTimeout(()=>c.classList.remove("pressed"),300);});});
    const pause=ms=>p.waitForTimeout(ms??800);
    const hover=async el=>{const b=await el.boundingBox();if(b)await p.mouse.move(b.x+b.width/2,b.y+b.height/2,{steps:10});await pause(250);};
    const click=async el=>{await hover(el);await el.click();await pause(550);};
    const select=async(el,value)=>{await hover(el);await el.selectOption(value);await pause(500);};
    const seat=async name=>{await click(p.locator("#agent-tree").getByText(name,{exact:true}));await p.locator("#active-name").getByText(name,{exact:true}).waitFor();};
    const send=async text=>{const field=p.getByLabel("Message selected agent");await click(field);await field.pressSequentially(text,{delay:14});
      await click(p.getByRole("button",{name:"Send message",exact:true}));};
    const button=(name)=>p.getByRole("button",{name,exact:true});
    const chip=async name=>{const card=p.locator(".tool-call-chip").filter({has:p.getByText(name,{exact:true})}).last();
      await card.locator(".tool-call-status").filter({hasText:/^done$/i}).waitFor();
      await click(card.locator("summary"));return card;};
    const inspector=async tab=>{await click(button("Open workspace inspector"));await click(p.getByRole("tab",{name:tab,exact:true}));};
    const fill=async(label,text)=>{const input=p.getByLabel(label,{exact:true});await hover(input);await input.fill(text);await pause(450);};
    const mark=(key)=>{duration[name]??={};duration[name][key]=(Date.now()-started)/1000;};
    mark("start");await pause(650);
    await flow({p,pause,click,select,seat,send,button,chip,inspector,fill,mark});
    await pause(1800);mark("end");
    console.log("PASS",name);
  } catch(error){console.log("FAIL",name,error.message.slice(0,800));process.exitCode=1;}
  finally{await context.close();if(video)await video.saveAs(dir+"/"+name+".webm");}
};
try {
  await run("setup",async({p,click,select,button,fill,seat,inspector,mark,pause})=>{
    await p.getByRole("heading",{name:"Provider setup",exact:true}).waitFor();
    const projectRoot=p.getByLabel("Project root",{exact:true});await projectRoot.waitFor();
    const providers=p.locator(".setup-provider");assert.equal(await providers.count(),3);
    for(const provider of ["Claude Code","Codex","Antigravity"])await p.getByRole("heading",{name:provider,exact:true}).waitFor();
    await pause(4500);mark("providers");
    await fill("Project root",workspace);await pause(4200);mark("root");
    const codex=p.locator(".setup-provider").filter({has:p.getByRole("heading",{name:"Codex",exact:true})});
    await codex.getByText("Installed and signed out",{exact:true}).waitFor();mark("providers");
    await click(codex.getByRole("button",{name:"Sign in with Codex",exact:true}));
    await codex.getByText("Complete sign-in in your browser. Nemo will confirm it here.",{exact:true}).waitFor();
    assert.equal(await codex.getByRole("link",{name:"Open Codex sign-in"}).count(),0);mark("signin");
    await codex.getByText("Installed and signed in",{exact:true}).waitFor({timeout:5000});await pause(800);
    await click(button("Choose models"));
    await p.getByRole("heading",{name:"Choose role models",exact:true}).waitFor();await pause(3500);
    const roles=[["nemo-control","Nemo Control"],["team-lead","Team lead"],["default-worker","Default Worker"]];
    const defaults={"Nemo Control":"codex","Team lead":"claude","Default Worker":"antigravity"};
    for(const [key,name] of roles){
      for(const provider of ["claude","codex","antigravity"]){
        const model=p.locator(`[data-setup-choice="${key}-${provider}"]`);
        await model.waitFor();
        const selected=await model.inputValue();await select(model,selected||{index:1});
      }
      const label={claude:"Claude Code",codex:"Codex",antigravity:"Antigravity"}[defaults[name]];
      await p.getByRole("radio",{name:`Default ${name}: ${label}`,exact:true}).check();await pause(3500);
    }
    await pause(2400);mark("models");
    await click(button("Review"));
    await p.getByRole("heading",{name:"Review and save",exact:true}).waitFor();
    await p.getByText(new RegExp(`Project root: .*Sample Project`)).waitFor();
    await p.locator(".setup-review").getByText(/Nemo Control:.*Codex.*\(default\)/).waitFor();
    await p.locator(".setup-review").getByText(/Team lead:.*Claude Code.*\(default\)/).waitFor();
    await p.locator(".setup-review").getByText(/Default Worker:.*Antigravity.*\(default\)/).waitFor();
    await pause(4500);mark("review");
    await click(button("Save and finish"));
    await p.locator("#setup-wizard-backdrop").waitFor({state:"hidden"});
    await seat("Nemo Control");
    await inspector("Overview");
    const effort=p.getByLabel("Effort",{exact:true});await effort.waitFor();
    await select(effort,"high");assert.equal(await effort.inputValue(),"high");await pause(3200);mark("effort");
    await p.locator("#active-activity").getByText("Ready to talk",{exact:true}).waitFor();await pause(7000);mark("ready");
    await pause(1300);mark("finish");
  },async p=>{
    let codexSignedIn=false;let loginStarted=false;let loginChecks=0;
    await p.route("**/api/setup",async route=>{
      const response=await route.fetch();const body=await response.json();body.providers.codex.signedIn=codexSignedIn;
      await route.fulfill({response,json:body});
    });
    await p.route("**/api/setup/codex-login",async route=>{
      const method=route.request().method();if(method==="POST"){loginStarted=true;loginChecks=0;}
      if(method==="GET"&&loginStarted&&loginChecks++>0)codexSignedIn=true;
      const body={status:!loginStarted?"signed-out":codexSignedIn?"signed-in":"pending",browserOpened:true,authUrl:"https://auth.openai.com/authorize?video-fixture=1"};
      await route.fulfill({status:200,contentType:"application/json",body:JSON.stringify(body)});
    });
  });
  await run("team-control",async({p,seat,send,mark,pause})=>{
    await send("Create a Release Review team with a lead named Release Lead.");
    await p.locator("#agent-tree").getByText("Release Lead",{exact:true}).waitFor();
    mark("lead");await pause(1300);
    await seat("Release Lead");
    await send("Add a worker called Release Notes and ask it to draft a release checklist.");
    await p.locator("#agent-tree").getByText("Release Notes",{exact:true}).waitFor();
    mark("worker");
    assert.ok(runner.store.listAgents().find(agent=>agent.name==="Release Notes")?.parentId);
  });
  await run("team-ui",async({p,click,fill,select,button,mark,pause})=>{
    await click(button("New team"));
    await fill("Team name","Field Notes");
    await click(button("Create team"));
    const team=runner.store.listTeams().find(t=>t.name==="Field Notes");
    assert.ok(team);
    mark("lead");
    const create=async(role,name,task)=>{
      await click(button("New agent"));
      await select(p.locator('#agent-form [name="teamRole"]'),role);
      await select(p.locator("#team-choice"),team.id);
      await fill("Name",name);await fill("Initial task",task);
      await click(button("Create and start"));
      await p.locator("#agent-tree").getByText(name,{exact:true}).waitFor();
      await pause(650);
    };
    await create("lead","Notes Lead","Review the field notes.");
    mark("worker");
    await create("worker","Notes Writer","Summarize the field notes in three bullets.");
  });
  await run("mcp",async({p,seat,send,chip,click,mark,pause})=>{
    await seat("Docs Lead");
    await send("List your team and delegate a changelog check to Docs Worker.");
    await chip("send_message");mark("tool");await pause(1000);
    const activity=p.locator("details.activity-details").filter({hasText:"CHANGELOG.md includes the latest release."}).last();
    await activity.waitFor();await click(activity.locator("summary"));mark("result");
  });
  await run("artefacts",async({p,seat,send,inspector,click,mark,pause})=>{
    await seat("Docs Worker");
    await send("Create and publish a CSV release checklist.");
    await p.getByText("I published release-checklist.csv.",{exact:false}).last().waitFor();
    mark("inspect");await inspector("Artefacts");
    await click(p.getByText("release-checklist.csv",{exact:true}).last());
    await p.getByText("Update changelog",{exact:true}).waitFor();mark("preview");await pause(1300);
    const link=p.getByRole("link",{name:/download/i});
    if (await link.count()) await click(link.last());
  });
  await run("workspace",async({p,click,select,inspector,button,seat,mark,pause})=>{
    await inspector("Settings");
    await click(button("Open setup wizard"));
    await p.getByLabel("Project root").waitFor();
    assert.match(await p.getByLabel("Project root").inputValue(),/Sample Project/);
    await pause(1700);mark("root");
    await click(p.locator("#setup-wizard-close"));
    const role=p.locator("#settings .role-editor").filter({has:p.getByText("Default Worker",{exact:true})});
    const model=role.getByLabel("CX · Codex model");
    await model.scrollIntoViewIfNeeded();
    await select(model,"gpt-6.2-sol");
    await click(role.getByRole("button",{name:"Save role",exact:true}));
    await p.getByText("Default Worker settings saved.",{exact:true}).waitFor();
    assert.equal(runner.store.getRoleDefinition("default-worker").codexModel,"gpt-6.2-sol");
    await seat("Docs Worker");
    await p.getByRole("tab",{name:"Overview",exact:true}).click();
    const overview=p.locator(".overview-agent");
    await overview.getByText("Full access",{exact:true}).waitFor();
    await overview.getByRole("button",{name:"Decommission agent",exact:true}).waitFor();
    assert.equal(runner.store.getAgent("worker")?.model,"gpt-6.2-sol");mark("full-access");
    await seat("Read-only Worker");
    await overview.getByText("Read-only",{exact:true}).waitFor();mark("read-only");
    await seat("Docs Worker");
    await p.route("**/api/pick-folder",route=>route.fulfill({status:200,contentType:"application/json",body:JSON.stringify({workspace:workspaceTarget})}));
    const browse=overview.getByRole("button",{name:"Browse",exact:true});
    const [workspaceResponse]=await Promise.all([
      p.waitForResponse(response=>response.url().endsWith("/api/agents/worker/workspace")&&response.request().method()==="POST"),
      click(browse),
    ]);
    assert.equal(workspaceResponse.status(),200);
    const workspaceResult=await workspaceResponse.json();
    const displayedWorkspace=await overview.locator(".overview-workspace-row .inspector-value").textContent();
    console.log("Workspace API value:",workspaceResult.workspace,"Overview value:",displayedWorkspace);
    assert.equal(workspaceResult.workspace,workspaceTarget);
    assert.equal(displayedWorkspace,workspaceTarget);
    assert.equal(runner.store.getAgent("worker")?.workspace,workspaceTarget);mark("workspace");
    runner.store.updateAgent("worker",{status:"working"});
    const workingBrowse=overview.getByRole("button",{name:"Browse",exact:true});
    await workingBrowse.waitFor({state:"attached"});
    assert.equal(await workingBrowse.isDisabled(),true);
    assert.equal(await workingBrowse.getAttribute("title"),"Stop the agent's current turn first");
    mark("working-tooltip");await pause(900);
    runner.store.updateAgent("worker",{status:"idle"});
    await workingBrowse.waitFor({state:"attached"});
    await p.waitForFunction(()=>{const browse=document.querySelector(".overview-workspace-row button");return browse instanceof HTMLButtonElement&&!browse.disabled;});
  });
  await run("models",async({p,seat,send,inspector,select,click,button,mark,pause})=>{
    await seat("Docs Worker");
    await send("Keep this note in our conversation.");
    await pause(950);
    await inspector("Overview");mark("switch");
    await select(p.getByLabel("Harness",{exact:true}),"claude");
    await select(p.getByLabel("Model",{exact:true}),"claude-haiku-4-5");
    const effort=p.getByLabel("Effort",{exact:true});await effort.waitFor();
    await select(effort,"medium");mark("effort");
    await click(button("Save harness and model"));
    await p.getByText("Harness and model saved.",{exact:true}).waitFor();
    assert.equal(runner.store.getAgent("worker").provider,"claude");
    assert.equal(runner.store.getAgent("worker").effort,"medium");mark("retained");
  });
  await run("chat",async({p,seat,send,chip,click,button,mark,pause})=>{
    await seat("Docs Lead");
    await send("Show the release summary as a table and list the team.");
    await p.getByRole("heading",{name:"Release summary",exact:true}).waitFor();
    mark("tool");await chip("list_agents");
    mark("older");await click(button("Load older history"));
    await p.getByText("Release log entry 20",{exact:true}).waitFor({state:"attached"});
    await pause(1200);
    await seat("Nemo Control");await seat("Docs Lead");
    await p.getByRole("heading",{name:"Release summary",exact:true}).waitFor();
  });
  await run("history-access",async({p,seat,send,chip,mark,pause})=>{
    await seat("Docs Lead");
    await send("Read Docs Worker's native history and show me the latest page.");
    const history=await chip("read_agent_history");mark("result");
    assert.match(await history.locator(".tool-call-result").textContent(),/items/);
    await pause(1500);
  });
  await run("usage",async({p,seat,inspector,click,button,mark,pause})=>{
    await seat("Usage Worker");
    const message="Tell me what usage details your runtime reports. Do not call tools.";
    const field=p.getByLabel("Message selected agent");await click(field);
    await field.pressSequentially(message,{delay:14});await click(button("Send message"));
    await p.getByText("Antigravity does not report token usage through its CLI.",{exact:true}).waitFor();
    mark("reply");
    await inspector("Usage");
    console.log("Runtime providers:",await p.evaluate(async()=>((await import("/provider/metadata.js")).RUNTIME_PROVIDER_IDS)));
    console.log("API provider state:",await p.evaluate(async()=>{const s=await fetch("/api/state").then(r=>r.json());return {usage:s.usage,plans:s.plans};}));
    console.log("Usage panel:",await p.locator("#usage").innerText());
    const antigravity=p.locator(".usage-provider").filter({has:p.getByText("Antigravity",{exact:true})});
    await antigravity.getByText("No usage reported.",{exact:true}).waitFor();
    mark("panel");await pause(1800);
  });
  await run("compaction",async({p,seat,send,mark,pause})=>{
    await seat("Archive Worker");await p.getByText("Context compacted",{exact:true}).last().waitFor();
    mark("checkpoint");await pause(1500);
    await send("Continue after the checkpoint.");
    await p.getByText("The same seat is ready for its next task after the checkpoint.",{exact:true}).last().waitFor();
    mark("resumed");
  });
  await run("archive",async({p,seat,send,chip,mark,pause})=>{
    await send("Rotate Archive Worker's history using its existing checkpoint.");
    const result=await chip("archive_history");
    assert.equal(JSON.parse(await result.locator(".tool-call-result").textContent()).rotated,true);
    mark("rotated");await pause(1000);
    await seat("Archive Worker");
    await send("Find the pre-checkpoint detail in your own archive index.");
    await p.getByText(/I found the archived detail/).last().waitFor();mark("recovered");
  });
} finally {
  const old=JSON.parse(await readFile(dir+"/timings.json","utf8").catch(()=>"{}"));
  await writeFile(dir+"/timings.json",JSON.stringify({...old,...duration},null,2));
  await browser.close();await app.close();await runner.close();
}
