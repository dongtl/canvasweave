// Offline import only. Preserve adjacent objects, repeated keys and decoded string contents.
import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const sha256 = value => createHash('sha256').update(value).digest('hex');
export function parsePromptObjects(raw) {
  const text = raw.replace(/^\uFEFF/, '');
  let position = 0, sourceObject = 0;
  const entries = [];
  const whitespace = () => { while (/\s/.test(text[position] ?? '') && position < text.length) position++; };
  const expect = character => {
    whitespace();
    if (text[position] !== character) throw new Error(`Invalid prompt import syntax at offset ${position}`);
    position++;
  };
  const string = () => {
    whitespace(); const start = position; expect('"');
    while (position < text.length) {
      const character = text[position++];
      if (character === '\\') { position++; continue; }
      if (character === '"') return JSON.parse(text.slice(start, position));
    }
    throw new Error(`Unterminated prompt string at offset ${start}`);
  };
  while (true) {
    whitespace(); if (position === text.length) break;
    expect('{'); sourceObject++; let sourceEntry = 0;
    whitespace(); if (text[position] === '}') { position++; continue; }
    while (true) {
      const name = string(); expect(':'); const content = string();
      entries.push({name, content, sourceObject, sourceEntry: ++sourceEntry, sourceOrder: entries.length + 1});
      whitespace(); if (text[position] === '}') { position++; break; }
      expect(',');
    }
  }
  return {entries, objectCount: sourceObject};
}

// Human classification by the function requested in each original prompt.
const definitions = [
  ['图像修复与扩图', [
    ['一键扩图', ['扩图', '补全画面', '保持构图']], ['修复老照片', ['老照片修复', '去划痕', '清晰度']],
    ['模糊照片变清晰', ['高清修复', '去模糊', '清晰度']], ['修复年代感照片', ['老照片修复', '去褪色', '去破损']],
  ]],
  ['人物与人像', [
    ['去皮肤磨皮塑料感', ['人像精修', '皮肤质感', '消除AI感']], ['调整身材比例', ['身材调整', '人物比例', '保留服装']],
    ['卡通人像', ['卡通头像', '人物转绘', 'Q版']], ['四宫格胶片风摄影', ['人像写真', '四宫格', '胶片风']],
    ['九宫格贴纸', ['人物贴纸', '九宫格', 'Q版']], ['消除人像AI痕迹', ['人像真实感', '消除AI感', '皮肤细节']],
    ['提升照片真实感', ['人像真实感', '消除AI感', '皮肤细节']],
  ]],
  ['元素移除', [
    ['一键移除饰品', ['饰品移除', '局部清理', '背景补全']], ['路人杂物消除', ['路人移除', '杂物清理', '阴影去除']],
    ['万物移除', ['元素移除', '阴影去除', '背景补全']],
  ]],
  ['创意视觉与海报', [
    ['分镜故事板', ['漫画分镜', '故事板', '人物一致性']], ['立体油画海报', ['油画风', '上下分区', '海报设计']],
    ['极简手账插画', ['建筑转绘', '手账插画', '照片排版']], ['旅行明信片立体效果', ['旅行卡片', '立体效果', '场景融合']],
    ['复古大片设计海报', ['复古海报', '胶片风', '照片排版']], ['极简纸雕拼贴插画', ['纸雕插画', '剪纸拼贴', '照片排版']],
    ['POV手机出框效果', ['人像出框', '手机屏幕', '立体错觉']], ['社交媒体成片', ['社交媒体配图', '照片优化', '构图调色']],
    ['手绘插画风格', ['手绘插画', '平涂', '照片转绘']], ['创意涂鸦效果', ['局部涂鸦', '蜡笔手绘', '饮品创意']],
    ['磨砂玻璃效果', ['磨砂玻璃', '纹理特效', '模糊效果']], ['长虹玻璃效果', ['长虹玻璃', '垂直条纹', '置换特效']],
    ['膨胀效果', ['充气质感', '立体字', '活动海报']], ['正负形创意', ['正负形', '超现实场景', '酒瓶创意']],
  ]],
  ['光影氛围与调色', [
    ['火烧云', ['天空替换', '黄昏', '火烧云']], ['丁达尔光', ['体积光', '室内光影', '暖金色调']],
    ['都市浓雾', ['雾气', '城市氛围', '电影调色']], ['赛博朋克', ['赛博朋克', '霓虹', '夜景']],
    ['自然明亮', ['光影增强', '自然调色', '动态范围']], ['蓝调夜景', ['夜景转换', '蓝调', '月光']],
    ['提升照片氛围感', ['氛围增强', '光影优化', '照片调色']], ['火烧云效果', ['天空替换', '黄昏', '火烧云']],
    ['赛博朋克街景', ['赛博朋克', '雨夜街景', '霓虹']],
  ]],
  ['产品精修与材质', [
    ['面料材质', ['服装精修', '面料纹理', '去褶皱']], ['真皮材质', ['皮具精修', '皮革纹理', '去瑕疵']],
    ['玻璃材质', ['产品精修', '玻璃通透', '去反光']], ['陶瓷材质', ['产品精修', '陶瓷釉面', '去瑕疵']],
    ['木头材质', ['产品精修', '木纹', '去划痕']], ['塑料材质', ['产品精修', '哑光塑料', '去瑕疵']],
    ['金属材质', ['产品精修', '金属拉丝', '去锈']], ['产品精修', ['产品精修', '白底主图', '材质还原']],
  ]],
  ['产品创意展示', [
    ['酷炫光效', ['产品光效', '科技感', '发光部件']], ['黑白手绘线稿', ['工业设计', '产品草图', '黑白线稿']],
    ['产品分解提示词', ['产品拆解', '爆炸图', '结构展示']], ['产品加光效', ['产品光效', '科技感', '发光部件']],
    ['平面转立体', ['包装样机', '平面转立体', '外观还原']], ['工业设计草图线稿', ['工业设计', '产品草图', '黑白线稿']],
    ['产品内部科技光效', ['产品光效', '科技感', '发光部件']],
  ]],
  ['产品场景融合', [
    ['产品溶图', ['产品融合', '去白底', '光影匹配']], ['产品置入场景融合', ['产品置入', '场景融合', '光影匹配']],
    ['产品去背景融合', ['产品融合', '去背景', '光影匹配']],
  ]],
];
const classifications = new Map(definitions.flatMap(([category, entries]) => entries.map(([name, tags]) => [name, {category, tags}])));

export function buildPromptCatalog(rawBytes) {
  const {entries, objectCount} = parsePromptObjects(rawBytes.toString('utf8'));
  const source = '提示词列表.json', sourceFile = 'imports/image-editing/提示词列表.json', sourceHash = sha256(rawBytes);
  const firstName = new Map(), firstContent = new Map();
  const items = entries.map(entry => {
    const classification = classifications.get(entry.name);
    if (!classification) throw new Error(`Missing manual classification for entry ${entry.sourceOrder}`);
    const contentHash = sha256(entry.content);
    const groupOrder = firstName.get(entry.name) ?? firstContent.get(contentHash) ?? entry.sourceOrder;
    firstName.set(entry.name, groupOrder); firstContent.set(contentHash, groupOrder);
    return {key: `prompt-list-${String(entry.sourceOrder).padStart(4, '0')}`, ...entry, ...classification,
      source, sourceFile, sourceHash, group: `prompt-list-group-${String(groupOrder).padStart(4, '0')}`, contentHash};
  });
  return {schemaVersion: 1, source: {name: source, file: sourceFile, sha256: sourceHash, objectCount, entryCount: items.length},
    categories: definitions.map(([name]) => ({name, count: items.filter(item => item.category === name).length})), items};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error('Usage: node scripts/import-prompts.mjs <source-file>');
  const raw = await readFile(process.argv[2]), catalog = buildPromptCatalog(raw);
  const directory = fileURLToPath(new URL('../resources/prompts/', import.meta.url));
  const original = join(directory, catalog.source.file);
  await mkdir(dirname(original), {recursive: true});
  await writeFile(original, raw); // Original bytes are retained, including whitespace and repeated keys.
  await writeFile(join(directory, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({entries: catalog.items.length, objects: catalog.source.objectCount, categories: catalog.categories}));
}
