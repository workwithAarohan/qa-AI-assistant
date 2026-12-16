import {mkdir,readFile,writeFile} from 'node:fs/promises';
const source=new URL('../public/assets/brand/',import.meta.url);
const target=new URL('../workspace-ui/public/assets/brand/',import.meta.url);
await mkdir(target,{recursive:true});
for(const name of ['aura.svg','aura.css']){
 const bytes=await readFile(new URL(name,source));let current;
 try{current=await readFile(new URL(name,target));}catch(error){if(error.code!=='ENOENT')throw error;}
 if(!current?.equals(bytes))await writeFile(new URL(name,target),bytes);
}
