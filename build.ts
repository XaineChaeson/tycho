import {build} from 'esbuild'
import {copyFile,mkdir,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {icon} from './web/icon.ts'

export async function buildWeb(dir='dist') {
  await mkdir(dir,{recursive:true})
  await build({entryPoints:{app:'web/main.ts',sw:'web/sw.ts'},bundle:true,format:'esm',target:'es2022',outdir:dir})
  for(const name of ['index.html','style.css','favicon.svg','manifest.webmanifest'])await copyFile('web/'+name,join(dir,name))
  for(const size of [192,512])await writeFile(join(dir,'icon-'+size+'.png'),icon(size))
}
if(import.meta.main)await buildWeb()
