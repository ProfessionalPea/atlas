// High-confidence patterns only; report paths, never matching credential values.
const {execFileSync}=require('node:child_process');
const fs=require('node:fs');
const patterns=[
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bsbp_[a-f0-9]{40}\b/,
  /\bsb_secret_[A-Za-z0-9_-]{20,}\b/,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{40,}\b/,
];
const root=execFileSync('git',['rev-parse','--show-toplevel'],{encoding:'utf8'}).trim();
const paths=execFileSync('git',['ls-files','-z'],{cwd:root,encoding:'utf8',maxBuffer:16*1024*1024}).split('\0').filter(Boolean);
let findings=0;
for(const path of paths){
  if(path==='backend/CheckSecrets.js'||!/\.(?:js|jsx|ts|tsx|mjs|cjs|json|ya?ml|md|txt|env|sql|py|sh|pem|key|html|ini|toml|conf)$/i.test(path)&&!/(?:^|\/)\.env(?:\.|$)/.test(path))continue;
  if(!fs.existsSync(root+'/'+path))continue;
  const content=fs.readFileSync(root+'/'+path,'utf8');
  if(patterns.some(re=>re.test(content))){console.error('Potential credential in tracked file: '+path);findings++;}
  if(/(?:^|\/)\.env(?:\.|$)/.test(path)&&!/(?:\.example|\.sample|\.template)$/.test(path)){console.error('Tracked environment file: '+path);findings++;}
}
if(findings)process.exitCode=1;
else console.log('Tracked-file secret scan passed (high-confidence patterns).');
