#!/usr/bin/env python3
"""Local prototype. Run with Python 3; no additional Python packages required."""
import os,json,time,threading,urllib.request,urllib.error,uuid,sqlite3,base64,secrets
from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
KEY=os.environ.get('GEMINI_API_KEY','')
DEVICE_TOKEN=os.environ.get('DEVICE_TOKEN','')
if len(DEVICE_TOKEN)<24: raise SystemExit('Set DEVICE_TOKEN to at least 24 random characters.')
VOICE_LOCK=threading.Lock(); last_voice=0
TOKEN=os.environ.get('CARE_TOKEN','')
if len(TOKEN)<24: raise SystemExit('Set CARE_TOKEN to a random password of at least 24 characters.')
db=sqlite3.connect(os.environ.get('CARE_DB_PATH','/tmp/care_history.sqlite'),check_same_thread=False)
db.execute('create table if not exists readings (time real, data text)');db.commit()
lock=threading.Lock(); latest={}; updated=0
PAGE='''<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><h1>Care pendant dashboard</h1><p>Experimental — not medical or emergency equipment. AI speech is generated.</p><input id="token" type="password" placeholder="CARE_TOKEN"><button onclick="load()">Connect</button><pre id="s"></pre><button onclick="cmd('talk')">Talk: record 5 seconds</button><button onclick="cmd('ack')">Acknowledge alarm</button><p>Talk records the pendant microphone, not this browser. Stay near the pendant. SpO₂ is unavailable.</p><script>async function load(){try{let r=await fetch('/status',{headers:{'Authorization':'Bearer '+token.value}});if(!r.ok)throw Error(r.status);document.getElementById('s').textContent=JSON.stringify(await r.json(),null,2)}catch(e){document.getElementById('s').textContent='Unavailable: '+e}}async function cmd(c){let r=await fetch('/command/'+c,{method:'POST',headers:{'Authorization':'Bearer '+token.value}});if(!r.ok)alert(await r.text())}setInterval(()=>{if(token.value)load()},2000)</script>'''
command=''
def generate(model,contents,config):
    if not KEY: raise ValueError('GEMINI_API_KEY missing')
    req=urllib.request.Request('https://generativelanguage.googleapis.com/v1beta/models/'+model+':generateContent',json.dumps({'contents':contents,'generationConfig':config}).encode(),{'x-goog-api-key':KEY,'Content-Type':'application/json'})
    with urllib.request.urlopen(req,timeout=50) as r: return json.load(r)['candidates'][0]['content']['parts']
def hindi_voice(wav):
    prompt='Listen to this Hindi recording and answer in Hindi in at most 40 words. Be a friendly elderly-care assistant. Do not diagnose, prescribe, or claim to summon help. For emergencies advise contacting a caregiver or emergency services directly.'
    parts=generate(os.environ.get('GEMINI_CHAT_MODEL','gemini-2.5-flash'),[{'role':'user','parts':[{'text':prompt},{'inlineData':{'mimeType':'audio/wav','data':base64.b64encode(wav).decode()}}]}],{'maxOutputTokens':512})
    reply=' '.join(p['text'] for p in parts if 'text' in p and not p.get('thought'))
    if not reply: raise ValueError('Empty reply')
    parts=generate(os.environ.get('GEMINI_TTS_MODEL','gemini-2.5-flash-preview-tts'),[{'role':'user','parts':[{'text':'Speak clearly in Hindi: '+reply}]}],{'responseModalities':['AUDIO'],'speechConfig':{'voiceConfig':{'prebuiltVoiceConfig':{'voiceName':'Kore'}}}})
    audio=next(p['inlineData'] for p in parts if 'inlineData' in p)
    mime=audio.get('mimeType','')
    if 'audio/L16' not in mime or '24000' not in mime: raise ValueError('Unexpected TTS audio format: '+mime)
    pcm=base64.b64decode(audio['data'])
    if len(pcm)>24000*2*40 or len(pcm)%2: raise ValueError('Invalid audio length')
    return reply,pcm
class Handler(BaseHTTPRequestHandler):
    def log_message(self,*a): pass
    def send(self,code,body,ctype='application/json'):
        if isinstance(body,str):body=body.encode()
        self.send_response(code);self.send_header('Content-Type',ctype);self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)
    def allowed(self):
        expected=DEVICE_TOKEN if self.path in ('/telemetry','/voice') else TOKEN
        if not secrets.compare_digest(self.headers.get('Authorization',''),'Bearer '+expected):self.send(401,'Unauthorized','text/plain');return False
        return True
    def do_GET(self):
        if self.path=='/health':return self.send(200,'ok','text/plain')
        if self.path=='/':return self.send(200,PAGE,'text/html; charset=utf-8')
        if not self.allowed():return
        if self.path=='/status':
            with lock:d=dict(latest);d['seconds_since_update']=round(time.time()-updated) if updated else None;d['stale']=not updated or time.time()-updated>5
            return self.send(200,json.dumps(d))
        self.send(404,'Not found','text/plain')
    def do_POST(self):
        global latest,updated,command,last_voice
        if not self.allowed():return
        try: n=int(self.headers.get('Content-Length',0))
        except ValueError: return self.send(400,'Invalid length','text/plain')
        if n<0 or n>200000:return self.send(413,'Too large','text/plain')
        body=self.rfile.read(n)
        try:
            if self.path=='/telemetry':
                d=json.loads(body)
                with lock:
                    latest=d;updated=time.time();db.execute('insert into readings values (?,?)',(updated,json.dumps(d)));db.execute('delete from readings where time < ?', (updated-86400,));db.commit();c=command;command=''
                return self.send(200,c,'text/plain')
            if self.path.startswith('/command/'):
                c=self.path.split('/')[-1]
                if c not in ('talk','ack'):return self.send(400,'Unknown command','text/plain')
                with lock:command=c
                return self.send(200,'Queued','text/plain')
            if self.path=='/voice':
                if not KEY:return self.send(503,'GEMINI_API_KEY is not configured','text/plain')
                if len(body)!=160044 or body[:4]!=b'RIFF' or body[8:12]!=b'WAVE':return self.send(400,'Expected five-second WAV','text/plain')
                if not VOICE_LOCK.acquire(blocking=False):return self.send(429,'Voice busy','text/plain')
                try:
                    if time.time()-last_voice<15:return self.send(429,'Wait before next voice request','text/plain')
                    last_voice=time.time()
                    reply,pcm=hindi_voice(body)
                    with lock:latest['last_reply']=reply
                    return self.send(200,pcm,'application/octet-stream')
                finally:VOICE_LOCK.release()
            self.send(404,'Not found','text/plain')
        except Exception as e:
            print('Request failed:',type(e).__name__,str(e)[:180],flush=True);self.send(502,'AI service failed; check Render logs or API quota','text/plain')
print('Care MVP started. History is temporary unless CARE_DB_PATH uses persistent storage. No emergency notifications.',flush=True)
ThreadingHTTPServer(('0.0.0.0',int(os.environ.get('PORT','8765'))),Handler).serve_forever()
