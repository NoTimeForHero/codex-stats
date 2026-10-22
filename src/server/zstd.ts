import fs from 'node:fs';

export class IncompleteZstdError extends Error {
  constructor() { super('Незавершённый кадр Zstandard'); this.name='IncompleteZstdError'; }
}

/**
 * Check frame boundaries without loading compressed payloads into memory.
 * RFC 8878 sections 3.1.1 and 3.1.2:
 * https://www.rfc-editor.org/rfc/rfc8878.html#section-3.1
 * Node's native decoder validates compression/checksums, but may accept EOF in
 * the middle of a frame. This pass requires complete framing and exact EOF.
 */
export function* zstdFrames(file: string, expectedSize: number): Generator<{start:number;end:number}> {
  const fd=fs.openSync(file,'r');
  let position=0;
  const buffer=Buffer.alloc(4);
  try {
    const size=fs.fstatSync(fd).size;
    if (size!==expectedSize) throw new Error('Сжатый журнал изменился во время чтения');
    const skip=(length:number)=>{
      if (length>size-position) throw new IncompleteZstdError();
      position+=length;
    };
    const read=(length:number)=>{
      if (length>size-position) throw new IncompleteZstdError();
      let read=0;
      while (read<length) {
        const count=fs.readSync(fd,buffer,read,length-read,position+read);
        if (!count) throw new IncompleteZstdError();
        read+=count;
      }
      position+=length;
      return buffer.readUIntLE(0,length);
    };
    if (!size) throw new IncompleteZstdError();
    while (position<size) {
      const start=position;
      const magic=read(4);
      if (magic>=0x184d2a50 && magic<=0x184d2a5f) {
        skip(read(4)); // Skippable frame payload length, excluding its header.
        continue;
      }
      if (magic!==0xfd2fb528) throw new Error('Неизвестный формат кадра Zstandard');
      const descriptor=read(1);
      if (descriptor & 0x08) throw new Error('Зарезервированный флаг Zstandard');
      const singleSegment=!!(descriptor & 0x20);
      const dictionaryBytes=[0,1,2,4][descriptor & 3];
      const contentSizeFlag=descriptor >>> 6;
      const contentBytes=contentSizeFlag===0 ? singleSegment ? 1 : 0 : [0,2,4,8][contentSizeFlag];
      skip((singleSegment ? 0 : 1)+dictionaryBytes+contentBytes);
      let last=false;
      do {
        const header=read(3),type=(header >>> 1) & 3,blockSize=header >>> 3;
        if (type===3 || blockSize>128*1024) throw new Error('Некорректный блок Zstandard');
        last=!!(header & 1);
        skip(type===1 ? 1 : blockSize); // RLE stores one byte, not blockSize bytes.
      } while (!last);
      if (descriptor & 0x04) skip(4);
      yield {start,end:position};
    }
  } finally { fs.closeSync(fd); }
}

export function validateZstdFile(file:string,size:number):void {
  // Exhaust the iterator before decoding any data; it holds only file offsets.
  for (const _frame of zstdFrames(file,size)) { /* complete validation pass */ }
}
