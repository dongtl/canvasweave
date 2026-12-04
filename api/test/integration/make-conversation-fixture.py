"""Minimal synthetic DOCX for the opt-in conversation acceptance test."""
from pathlib import Path
from io import BytesIO
import sys
from PIL import Image, ImageDraw
from docx import Document
from docx.shared import Inches

out=Path(sys.argv[1])
out.mkdir(parents=True,exist_ok=True)
image=Image.new("RGB",(640,480),"white")
draw=ImageDraw.Draw(image)
draw.ellipse((190,110,450,370),fill="#2465CE")
image.save(out/"reference.png")
doc=Document()
doc.add_heading("几何插画测试材料",0)
doc.add_paragraph("主体是一枚蓝色圆形，没有品牌、标志或文字。画面用于软件联调，不代表任何真实产品。")
doc.add_paragraph("创作要求：保留圆形主体的蓝色与轮廓，使用明亮浅色背景，可以添加柔和的几何阴影。仅制作一张图片，不要添加文字。")
doc.add_picture(str(out/"reference.png"),width=Inches(4))
doc.save(out/"geometry.docx")
print("Synthetic conversation material prepared.")
