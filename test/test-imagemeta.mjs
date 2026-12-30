#!/usr/bin/env node
/**
 * 图像元信息自测：`node test-imagemeta.mjs`
 *
 * 守的是一条纯函数判据（扩展名 ↔ mediaType、按真实内容嗅探格式）：
 * 表情包打标、收图识图、生图回传三处都依赖它，被改坏不会在业务测试里立刻冒出来。
 */
import { IMAGE_EXTS, MIME_BY_EXT, isImageExt, mediaTypeOf, sniffImage } from '../lib/shared/imagemeta.js';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail === '' ? '' : ' — ' + detail)); }
}

console.log('1. 扩展名判定');
{
  check('IMAGE_EXTS 覆盖六种常见图片', IMAGE_EXTS.size === 6 && ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'].every((e) => IMAGE_EXTS.has(e)), JSON.stringify([...IMAGE_EXTS]));
  check('isImageExt 大小写不敏感', isImageExt('Photo.PNG') === true && isImageExt('a.JPeG') === true);
  check('isImageExt 拒绝非图片扩展名', isImageExt('notes.txt') === false && isImageExt('archive.tar.gz') === false);
  check('isImageExt 空值安全', isImageExt(undefined) === false && isImageExt(null) === false && isImageExt('') === false);
  check('isImageExt 只认最后一段扩展名', isImageExt('dir.png/inner.txt') === false);
}

console.log('2. 扩展名 → mediaType');
{
  check('MIME_BY_EXT 六项映射', MIME_BY_EXT['.jpg'] === 'image/jpeg' && MIME_BY_EXT['.png'] === 'image/png' && MIME_BY_EXT['.gif'] === 'image/gif' && MIME_BY_EXT['.webp'] === 'image/webp' && MIME_BY_EXT['.bmp'] === 'image/bmp');
  check('mediaTypeOf 正常路径', mediaTypeOf('qq-images/x/a.png') === 'image/png' && mediaTypeOf('a.WEBP') === 'image/webp');
  check('mediaTypeOf 未知/空值回退 image/jpeg', mediaTypeOf('a.bin') === 'image/jpeg' && mediaTypeOf('') === 'image/jpeg' && mediaTypeOf(null) === 'image/jpeg');
}

console.log('3. 按真实内容嗅探（不信扩展名）');
{
  const pad = (bytes) => Buffer.concat([Buffer.from(bytes), Buffer.alloc(16)]);
  check('JPEG 魔数', sniffImage(pad([0xff, 0xd8, 0xff, 0xe0])) === 'jpeg');
  check('PNG 魔数', sniffImage(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])) === 'png');
  check('GIF 魔数', sniffImage(pad([0x47, 0x49, 0x46, 0x38])) === 'gif');
  check('WEBP 魔数（RIFF....WEBP）', sniffImage(pad([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])) === 'webp');
  check('BMP 魔数', sniffImage(pad([0x42, 0x4d])) === 'bmp');
  check('未知内容返回 null', sniffImage(pad([0x00, 0x01, 0x02, 0x03])) === null);
  check('短缓冲/空值返回 null', sniffImage(Buffer.from([0xff, 0xd8, 0xff])) === null && sniffImage(null) === null && sniffImage(undefined) === null);
  check('RIFF 但不是 WEBP 返回 null', sniffImage(pad([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45])) === null);
}

console.log('\n' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exitCode = 1;
