"""Synthetic local integration input, unrelated to any customer."""
from pathlib import Path
from io import BytesIO
from PIL import Image, ImageDraw
from docx import Document
from docx.shared import Inches

out = Path(__file__).resolve().parents[2] / 'artifacts/local-fixture'
out.mkdir(parents=True, exist_ok=True)
doc = Document()
doc.add_paragraph('本地联调样例：红色包装。以下内容仅供软件测试，不代表真实企业。')
for i, color in enumerate(['#b82b32', '#a92a2d', '#cc3c35'], 1):
    image = Image.new('RGB', (640, 480), '#eeeeeb')
    draw = ImageDraw.Draw(image)
    draw.rectangle((220, 100, 420, 390), fill=color)
    draw.rectangle((240, 180, 400, 230), fill='white')
    raw = BytesIO(); image.save(raw, 'PNG')
    doc.add_paragraph(f'测试图片 {i}，产品包装为红色。')
    doc.add_picture(BytesIO(raw.getvalue()), width=Inches(4))
doc.save(out / '本地样例.docx')
Image.new('RGB', (128, 128), '#c8dded').save(out / 'mock-edit.png')
print('Synthetic local fixture prepared.')
