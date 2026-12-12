"use strict";
const fs=require('node:fs/promises'),fsSync=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {SessionRecorder}=require('./session-io.cjs');
const {SessionJournal}=require('./session-journal.cjs');
/** @brief 实验从显式开始起按观察串口原样录制；每轮实验独立保存为文件夹（raw_serial.csv、session.json、observations.csv、result.json），失败可重试。 */
class ExperimentSession {
  constructor(localization,directory){this.localization=localization;this.directory=directory;this.active=false;this.saving=false;this.finalized=false;this.recordingStopped=false;this.error='';this.journal=null;this.obsStream=null;this.obsPath='';this.obsBlocked=false;}
  snapshot(){const s=this.localization.snapshot();return {...s,stage:this.active?s.stage:0,canAdvance:this.active&&!this.finalized&&s.canAdvance,experimentActive:this.active,saving:this.saving,recordingError:this.error};}
  async start(){
    if(this.starting||this.active)throw Error('实验已经开始，请先重置并保存');
    if(!this.localization.source)throw Error('请选择已连接的观察串口');
    this.starting=true;this.error='';this.finalized=false;this.recordingStopped=false;this.journal=null;
    try{
      const tempDir=path.join(this.directory,'experiments',randomUUID());
      this.recorder=new SessionRecorder(tempDir,this.localization.source,error=>{this.error=error;});
      await new Promise((resolve,reject)=>{this.recorder.stream.once('open',resolve);this.recorder.stream.once('error',reject);});
      this.obsPath=path.join(tempDir,'observations.csv');this.obsBlocked=false;
      this.obsStream=fsSync.createWriteStream(this.obsPath);
      this.obsStream.on('error',()=>{this.obsBlocked=true;});
      this.obsStream.write('timestamp_ms,port,node_a,node_b,distance_m,kind\r\n');
      this.localization.reset();this.startedAt_ms=Date.now();this.active=true;return this.snapshot();
    }finally{this.starting=false;}
  }
  /** @brief 开始完成后在同一事件循环创建初始状态；首项始终为afterChunks=0的start。 */
  beginJournal(context={}){
    if(!this.active||!this.recorder)throw Error('实验尚未开始，不能创建操作记录');
    if(this.journal)throw Error('实验操作记录已经创建');
    this.journal=new SessionJournal(this.recorder.file,{source:this.localization.source,startedAt_ms:this.startedAt_ms,initial:context,onError:message=>{this.error='实验操作记录写入失败：'+message;}});
    return this.journal;
  }
  /** @brief 在调用时同步取块数及阶段，持久化任务不改变原始CSV或块边界。 */
  recordOperation(action,details={}){
    if(!this.journal)this.beginJournal();
    const stage=this.localization.stage;
    this.journal.record(action,{afterChunks:this.recorder.chunks,at_ms:Date.now(),stageBefore:stage,stageAfter:stage,...details});
    return this.flushJournal();
  }
  async flushJournal(){if(this.journal)await this.journal.flush();}
  stopRecording(){this.recordingStopped=true;}
  capture(port,chunk,time){if(this.active&&!this.finalized&&!this.recordingStopped&&port===this.localization.source)this.recorder.write(chunk,time);}
  recordObservation(time,port,nodeA,nodeB,distanceM,kind){
    if(!this.active||this.finalized||this.recordingStopped||port!==this.localization.source||!this.obsStream||this.obsBlocked)return;
    if(!this.obsStream.write([time,port,nodeA,nodeB,distanceM,kind].join(',')+'\r\n'))this.obsBlocked=true;
  }
  async closeObservations(){const s=this.obsStream;if(!s||s.writableEnded)return;await new Promise(resolve=>{s.end(resolve);});}
  /** @brief 首次结束时冻结原始流；保存失败保留本轮，目标文件夹内四份文件必须全部写入成功。 */
  async reset(destination){
    if(!this.active)throw Error('请先开始实验');
    if(this.saving)throw Error('正在保存本轮实验');
    const boundary={afterChunks:this.recorder.chunks,at_ms:Date.now(),stageBefore:this.localization.stage};
    if(typeof destination!=='string'||!path.isAbsolute(destination)){
      await this.recordOperation('reset',{...boundary,success:false,error:'实验保存路径必须是绝对路径'});
      throw Error('实验保存路径必须是绝对路径');
    }
    this.saving=true;this.error='';const created=[];let resetOperation,expDir='';
    try{
      if(!this.journal)this.beginJournal();
      if(!this.finalized){this.finalized=true;this.journal.record('end',{...boundary,success:true,stageAfter:boundary.stageBefore});this.journal.end(boundary.at_ms);}
      await this.recorder.close();
      await this.closeObservations();
      if(this.recorder.incomplete)throw Error('本轮记录不完整：'+this.recorder.error);
      if(this.journal.incomplete)throw Error('操作记录不完整：'+this.journal.error);
      await fs.mkdir(destination,{recursive:true});
      const stamp=new Date().toISOString().replace(/[:.]/g,'-');
      expDir=path.join(destination,`Experiment-${stamp}-${randomUUID().slice(0,8)}`);
      await fs.mkdir(expDir,{recursive:true});
      const filePath=path.join(expDir,'raw_serial.csv'),sessionFilePath=path.join(expDir,'session.json'),
        observationsFilePath=path.join(expDir,'observations.csv'),resultFilePath=path.join(expDir,'result.json');
      resetOperation=this.journal.record('reset',{...boundary,success:true,stageAfter:0});
      await this.flushJournal();
      await fs.copyFile(this.recorder.file,filePath,fsSync.constants.COPYFILE_EXCL);created.push(filePath);
      await fs.copyFile(this.journal.file,sessionFilePath,fsSync.constants.COPYFILE_EXCL);created.push(sessionFilePath);
      await fs.copyFile(this.obsPath,observationsFilePath,fsSync.constants.COPYFILE_EXCL);created.push(observationsFilePath);
      const resultPayload={savedAt_ms:Date.now(),startedAt_ms:this.startedAt_ms,endedAt_ms:boundary.at_ms,source:this.localization.source,result:this.localization.snapshot()};
      await fs.writeFile(resultFilePath,JSON.stringify(resultPayload,null,2),{flag:'wx'});created.push(resultFilePath);
      this.active=false;this.recordingStopped=false;this.error='';this.obsStream=null;this.obsPath='';this.localization.reset();
      return {...this.snapshot(),filePath,sessionFilePath,observationsFilePath,resultFilePath,expDir};
    }catch(error){
      for(const file of created)try{await fs.unlink(file);}catch{}
      if(expDir)try{await fs.rmdir(expDir);}catch{}
      const message=error.message;this.error=message;
      try{
        if(resetOperation)this.journal.revise(resetOperation,{success:false,stageAfter:boundary.stageBefore,error:message});
        else if(this.journal)this.journal.record('reset',{...boundary,success:false,stageAfter:boundary.stageBefore,error:message});
        await this.flushJournal();
      }catch(journalError){this.error=message+'；操作记录未保存：'+journalError.message;}
      throw Error('实验保存失败，记录已保留：'+this.error);
    }finally{this.saving=false;}
  }
  /** @brief 丢弃本轮录制与临时目录并回到等待阶段，不写入目标实验文件夹。 */
  async discard(){
    if(this.saving)throw Error('正在保存本轮实验');
    if(!this.active){this.localization.reset();return this.snapshot();}
    const tempDir=this.obsPath?path.dirname(this.obsPath):(this.recorder?.file?path.dirname(this.recorder.file):'');
    this.saving=true;
    try{
      await this.recorder?.close();
      await this.closeObservations();
      if(tempDir)try{await fs.rm(tempDir,{recursive:true,force:true});}catch{}
      this.active=false;this.finalized=false;this.recordingStopped=false;this.error='';this.journal=null;this.obsStream=null;this.obsPath='';this.recorder=null;
      this.localization.reset();
      return this.snapshot();
    }finally{this.saving=false;}
  }
  async close(){
    let failure;
    try{
      if(this.active&&!this.finalized){
        if(!this.journal)this.beginJournal();
        this.finalized=true;const at_ms=Date.now(),stage=this.localization.stage;
        this.journal.record('end',{afterChunks:this.recorder.chunks,at_ms,success:true,stageBefore:stage,stageAfter:stage});this.journal.end(at_ms);
      }
    }catch(error){failure=error;}
    await this.recorder?.close();await this.closeObservations();await this.flushJournal();if(failure)throw failure;
  }
}
module.exports={ExperimentSession};
