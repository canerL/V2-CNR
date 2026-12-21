@echo off
chcp 65001 >nul
node -e "const c=require('node:crypto'); const b=(n)=>c.randomBytes(n).toString('base64').replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''); console.log('\n=== CLOUDFLARE WORKER SECRETS ===\n'); console.log('JWT_SECRET     = ' + b(48)); console.log('ENCRYPTION_KEY = ' + b(32)); console.log('\nBu iki degeri Cloudflare Dashboard -> Settings -> Variables and Secrets (Secret) alanina ekleyin.\n');"
pause
