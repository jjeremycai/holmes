import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { Control } from "../src/control.ts"
import { type Env } from "../src/credentials.ts"
import { deliveryEnv } from "../src/preferences.ts"
import { probe } from "../src/probes.ts"
import { route } from "../src/adapters.ts"
import { Store } from "../src/digests.ts"
import { digestEmail } from "../src/email.ts"

let home: string, panel: Control, values: Env
const settings = {
  linq: true, linqPhone: "+12025550102", telegram: false, slack: false, email: false, sms: false,
  agent: true, agentBrief: "Prepare drafts for me.",
}
const save = async (data: object) => writeFile(join(home, "delivery.json"), JSON.stringify(data))
const credentials = { LINQ_API_KEY: "synthetic", LINQ_WEBHOOK_SECRET: "whsec_" + Buffer.alloc(32, 4).toString("base64") }
const storeLinq = () => panel.handle({ action: "save", channel: "linq", values: credentials })
const fake = ((url: string, init: RequestInit) => {
  expect(init.redirect).toBe("error")
  expect(url).toEndWith("/v3/phone_numbers")
  return Response.json({ phone_numbers: [{}] })
}) as unknown as typeof fetch
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "holmes-dashboard-"))
  values = {}
  panel = new Control(home, {
    read: async () => ({ ...values }),
    write: async data => { values = data },
  }, {}, fake)
  await save(settings)
})
afterEach(async () => {
  panel.closeLogin()
  await panel.stop()
  await rm(home, { recursive: true, force: true })
})

test("panel stores only named fields and exposes presence, never credential values", async () => {
  const state = await storeLinq()
  expect(state.stored.sort()).toEqual(Object.keys(credentials).sort())
  expect(JSON.stringify(state)).not.toContain("synthetic")
  expect(await readdir(home)).toEqual(["delivery.json"])
  expect(await readFile(join(home, "delivery.json"),"utf8")).not.toContain("synthetic")
  expect((await panel.handle({ action: "test", channel: "linq" })).message).toContain("connected")
  for (const channel of ["linq", "constructor", "__proto__"]) {
    expect((await panel.handle({action:"save",channel,values:{PATH:"secret"}})).error).toBeTruthy()
  }
  expect((await panel.handle({action:"forget",channel:"linq"})).error).toBeTruthy()
  expect((await panel.handle({action:"forget",channel:"linq",confirm:true})).stored).toEqual([])
  expect((await panel.handle({action:"test",channel:"linq"})).error).toBeTruthy()
})

test("listener owns a loopback port, rejects unsigned messages, restarts and stops", async () => {
  const held = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
  const port = held.port!
  await save({...settings, listenPort: String(port)})
  await storeLinq()
  expect((await panel.handle({action:"start"})).error).toContain("port")
  await held.stop(true)
  try {
    for(const action of ["start","status","restart"]) {
      expect((await panel.handle({action})).port).toBe(port)
      const url = "http://127.0.0.1:" + port
      expect((await fetch(url + "/control",{method:"POST"})).status).toBe(404)
      expect((await fetch(url + "/webhooks/linq",{method:"POST",body:"{}"})).status).toBe(401)
    }
    await save({...settings, linq:false})
    expect((await panel.handle({action:"status"})).port).toBeNull()
    await save({...settings,listenPort:String(port)})
    expect((await panel.handle({action:"start"})).port).toBe(port)
    expect((await panel.handle({action:"stop"})).port).toBeNull()
  } finally { await held.stop(true) }
})

test("no automatic replay or unreviewed digest after preview changes", async () => {
  await storeLinq()
  await mkdir(join(home,"digests"))
  const path=join(home,"digests/2027-01-01-120000.md")
  await writeFile(path,"Initial\n")
  const {token}=await panel.handle({action:"preview"})
  expect(token).toBeTruthy()
  await writeFile(path,"Changed\n")
  expect((await panel.handle({action:"send",confirm:token})).error).toContain("changed")
  expect((await panel.handle({action:"watch"})).error).toBeTruthy()
  expect((await panel.handle({action:"watch",confirm:true})).watching).toBe(true)
  await panel.tick()
  expect((await panel.handle({action:"history"})).history).toEqual([])
  expect((await panel.handle({action:"unwatch"})).watching).toBe(false)
})

test("provider checks use only read operations and never echo provider errors", async () => {
  const env={
    TELEGRAM_BOT_TOKEN:"999:fixture",HOLMES_TELEGRAM_CHAT_ID:"42",HOLMES_EMAIL_FROM:"test@example.org",
    TWILIO_ACCOUNT_SID:"AC"+"a".repeat(32),TWILIO_PHONE_NUMBER:"+12025550100",PHOTON_PROJECT_ID:"pho_prj_test",
    PHOTON_AGENT_USER_ID:"pho_usr_agent",HOLMES_PHOTON_USER_ID:"pho_usr_reader",
  }
  const mock = (async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("error")
    expect(init.body).toBeUndefined()
    if(url.endsWith("/domains"))return Response.json({data:[{name:"example.org",status:"verified"}]})
    if(url.endsWith("auth.test"))return Response.json({ok:true,user_id:"U1"})
    if(url.includes("/getChat?"))return Response.json({ok:true,result:{type:"private",id:42}})
    if(url.includes("/IncomingPhoneNumbers.json?"))return Response.json({incoming_phone_numbers:[
      {phone_number:env.TWILIO_PHONE_NUMBER,capabilities:{sms:true}},
    ]})
    if(url.includes("/users/"))return Response.json({id:url.split("/").at(-1),kind:"agent",platform:"imessage"})
    throw Error("Unexpected URL")
  }) as unknown as typeof fetch
  for(const c of ["email","telegram","slack","sms","photon"] as const) expect(await probe(c,env,mock)).toBeTruthy()
  await storeLinq()
  const bad = new Control(home,{read:async()=>values,write:async()=>{}},{},
    (async()=>{throw Error("synthetic")}) as unknown as typeof fetch)
  expect(JSON.stringify(await bad.handle({action:"test",channel:"linq"}))).not.toContain("synthetic")
})

test("email Reply-To is opt-in and sent to the configured agent mailbox",async()=>{
  const env={HOLMES_EMAIL_FROM:"digest@example.com",RESEND_API_KEY:"fixture"}
  const data={...settings,email:true,address:"reader@example.com",replyTo:"agent@example.com"}
  await save({...data,agent:false})
  expect((await deliveryEnv(home,env)).HOLMES_REPLY_TO).toBeUndefined()
  await save(data)
  let body:any
  const mock=Bun.serve({port:0,hostname:"127.0.0.1",async fetch(req){
    body=await req.json()
    return Response.json({id:"ok"})
  }})
  try {
    const dest=route("email",await deliveryEnv(home,env),"http://127.0.0.1:"+mock.port)
    if(dest.channel==="email")await dest.send(digestEmail({id:"2027-01-01-120000",body:"Digest"}),"2027-01-01-120000")
    expect(body.reply_to).toBe(data.replyTo)
  } finally {await mock.stop(true)}
})

test("MCP agent reads notes, imports matching email once, saves results and respects revocation",async()=>{
  const data={...settings,email:true,address:"reader@example.com",replyTo:"agent@example.com"}
  await save(data)
  const db=new Store(home)
  const id="b".repeat(64)
  db.claim(id,"linq","2027-01-01-000000","reply","What changed?")
  db.finish(id,"saved")
  db.close()
  const client=new Client({name:"tester",version:"1"})
  const call=(name:string,args={})=>client.callTool({name,arguments:args})
  try{
    await client.connect(new StdioClientTransport({
      command:process.execPath, args:["--no-env-file","--no-install",join(import.meta.dir,"../src/agent.ts")],
      env:{HOLMES_HOME:home},
    }))
    expect((await client.listTools()).tools.map(t=>t.name).sort()).toEqual(["email_reply_save","reply_list","reply_resolve"])
    expect(JSON.stringify(await call("reply_list"))).toContain("What changed?")
    const email={messageId:"mail1",from:data.address,to:data.replyTo,subject:"Re: Holmes · 2027-01-01",text:"Question"}
    expect((await call("email_reply_save",{...email,from:"someone@example.com"})).isError).toBe(true)
    for(let i=0;i<2;i++)expect((await call("email_reply_save",email)).isError).toBeFalsy()
    await call("reply_resolve",{id,result:"My draft"})
    expect(JSON.stringify(await call("reply_list"))).not.toContain("What changed?")
    const history=await panel.handle({action:"history"})
    expect(history.inbox.length).toBe(2)
    expect(history.inbox[1].result).toBe("My draft")
    await save({...data,agent:false})
    expect((await call("reply_list")).isError).toBe(true)
    expect((await call("email_reply_save",email)).isError).toBe(true)
  } finally {await client.close()}
})

test("native panel worker rejects cross-origin controls and reuses a private session", async () => {
  const child = Bun.spawn([join(import.meta.dir,"../../holmes"),"settings","0"], {
    env: { PATH: process.env.PATH, HOLMES_HOME: home, HOME: home },
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
  })
  try {
    const url = new URL(new TextDecoder().decode((await child.stdout.getReader().read()).value).trim())
    const control = (action: string, origin = url.origin) => fetch(new URL("/control", url), {
      method: "POST", headers: { Origin: origin, "X-Holmes": "settings" },
      body: JSON.stringify({ action }), signal: AbortSignal.timeout(5000),
    })
    expect((await control("start","https://invalid.example")).status).toBe(403)
    expect((await control("history")).status).toBe(200)
    expect(await (await control("preview")).json()).toEqual({ error: "No saved digest yet." })
    expect(await (await control("bad")).json()).toEqual({ error: "Unknown action." })
  } finally { child.kill(); await child.exited }
})
