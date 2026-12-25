import {build} from 'esbuild'
import {copyFile,mkdir} from 'node:fs/promises'
await mkdir('dist',{recursive:true})
await build({entryPoints:['web/main.ts'],bundle:true,format:'esm',target:'es2022',outfile:'dist/app.js'})
for (const f of ['index.html','style.css']) await copyFile('web/'+f,'dist/'+f)
