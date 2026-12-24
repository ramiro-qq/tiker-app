// Run from repository root. --live makes at most six billable AgentQL requests.
import {mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
const pages = [
  ['rust','https://doc.rust-lang.org/book/ch04-01-what-is-ownership.html','ownership','String::from'],
  ['react','https://react.dev/learn/passing-props-to-a-component','props','Avatar'],
  ['agentql','https://docs.agentql.com/quick-start','AgentQL','API key'],
  ['quotes','https://quotes.toscrape.com/js/','Einstein','Marilyn Monroe'],
  ['delayed','https://quotes.toscrape.com/js-delayed/','Einstein','Marilyn Monroe'],
  ['table','https://the-internet.herokuapp.com/tables','Bach','Doe'],
]
const dir = mkdtempSync(join(tmpdir(),'tiker-probe-'))
const live = process.argv.includes('--live')
if(live && existsSync('.env.local')) process.loadEnvFile('.env.local')
const key = process.env.AGENTQL_API_KEY
if(live && !key) throw Error('AGENTQL_API_KEY required')
const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const run = (cmd,args)=>execFileSync(cmd,args,{encoding:'utf8',maxBuffer:16e6,timeout:30000,stdio:['ignore','pipe','ignore']})
try {
  for(const [name,url] of pages){
    try {
      const html = run('curl',['-fsSL','--retry','2','--max-time','8',url])
      writeFileSync(join(dir,name+'.html'),html)
      writeFileSync(join(dir,name+'.url'),url)
    } catch {console.warn(name,'HTTP unavailable')}
  }
  for(const [name,url] of pages.slice(3,5)){
    try {
      const html = run(chrome,['--headless','--user-data-dir='+join(dir,name+'profile'),'--virtual-time-budget=15000','--dump-dom',url])
      if(html.includes('chrome-error://')) throw Error()
      writeFileSync(join(dir,name+'-dom.html'),html)
      writeFileSync(join(dir,name+'-dom.url'),url)
    } catch {console.warn(name,'render unavailable')}
  }
  execFileSync('cargo',['test','--manifest-path','src-tauri/Cargo.toml','--lib','agentql_baseline','--','--ignored'],{stdio:'inherit',env:{...process.env,AGENTQL_FIXTURES:dir}})
  console.log('sample reader characters keyword_hits links')
  for(const [name,url,...terms] of pages){
    const report=(label,body,links)=>{
      if(typeof body!=='string'||!Array.isArray(links)) throw Error('Invalid result')
      console.log(name,label,Array.from(body).length,terms.filter(t=>body.toLowerCase().includes(t.toLowerCase())).length+'/2',links.length)
    }
    for(const suffix of ['','-dom']){
      const path=join(dir,name+suffix+'.json')
      if(!existsSync(path)) continue
      const data=JSON.parse(readFileSync(path))
      report('quick'+suffix,data.quick,data.navigation)
      report('research'+suffix,data.research,data.links)
    }
    if(!live) continue
    const start=Date.now()
    try {
      const response=await fetch('https://api.agentql.com/v1/query-data',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(60000),
        headers:{'X-API-Key':key,'Content-Type':'application/json'},
        body:JSON.stringify({url,query:'{ body(Complete verbatim main content including code and table rows) links[] { title url } }',params:{wait_for:name==='delayed'?12:2}})
      })
      if(!response.ok) throw Error('AgentQL HTTP '+response.status)
      const {data}=await response.json()
      const body=data.body??''
      const links=data.links??[]
      report('AgentQL',body,links)
      const path=join(dir,name+'.json')
      const baseline=existsSync(path)?JSON.parse(readFileSync(path)):null
      const urls=new Set(links.flatMap(link=>{
        try {return link?.url?[new URL(link.url,url).href]:[]} catch{return []}
      }))
      const normalize=s=>s.replace(/\s+/g,' ').trim()
      const chunks=baseline?.quick.split('\n').map(normalize).filter(s=>s.length>=40)??[]
      const text=normalize(body)
      console.log(name,Date.now()-start,'ms', 'matching long lines',chunks.filter(s=>text.includes(s)).length,'/',chunks.length,'shared links',baseline?.navigation.filter(h=>urls.has(h)).length,'unique urls',urls.size,'code samples',body.match(/String::from|function Avatar|query_data/g)?.length??0)
      console.log(name,JSON.stringify([body.slice(0,70),body.slice(-70)]))
    } catch(error) {
      console.warn(name,error.message,error.cause?.code??'')
      process.exitCode=1
      if(/HTTP (401|403|429)/.test(error.message)) break
    }
  }
} finally {rmSync(dir,{recursive:true,force:true})}
