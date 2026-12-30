# V15 — chỉ tên hai từ, giữ địa chỉ tách trường V14

Mỗi họ tên chỉ có **một tên riêng + một họ nguồn**, đúng một dấu cách ASCII.
Không danh xưng, không tên đệm, không họ nhiều cụm. Mặc định 100% tên hai từ.
`--three-token-percent` chỉ nhận 0; giá trị khác 0 báo lỗi trước ghi.
Kho mặc định 11.832 tên riêng và 9.805 họ đơn giữ nguyên chính tả nguồn/curation.
Ưu tiên thành phần nguồn dài và dùng hết chu kỳ trước khi lặp; không khẳng
định độ hiếm ngoài đời hoặc tên đã được người bản ngữ duyệt.

Lô 10.000 mặc định có 10.000 tên riêng khác nhau, 10.000 họ tên khác nhau;
9.610 họ dùng một lần, 195 họ dùng hai lần. Ngưỡng họ 14 vẫn là chế độ thử họ dài,
còn 435 họ, lặp 22–23 lần trong lô 10.000. Kho rỗng báo lỗi trước ghi.

```powershell
python -X utf8 gen_thai.py --count 10000 --seed 42 --check-only
python -X utf8 gen_thai.py --count 10000 --seed 42 --output work/thai_qa/UZBEKISTAN.txt --provenance-output work/thai_qa/address_pattern_log.txt
python -X utf8 gen_thai.py --count 10000 --seed 42 --surname-min-codepoints 14 --check-only
```

Giữ UZBEKISTAN.txt và address_pattern_log.txt, mỗi bản 7 dòng UTF-8:
Thailand; họ tên; tỉnh; huyện/quận; Address 1; Address 2; postal 5 số ASCII.
Địa chỉ toàn quốc nhất quán cùng catalog; mặc định detailed/coverage_first,
chữ số Thái, ngưỡng họ 1. Address 1=nhà/Moo/làng/ngõ/đường;
Address 2 = dự án/tòa/tầng/phòng khi có, rồi xã/phường. Không lặp tỉnh/huyện/postal
vào hai dòng địa chỉ. Cách render địa chỉ và semantic identity V14 giữ nguyên.

V15 sinh mới chỉ 2 từ; reader vẫn đọc V14/V13/V12/V11 và legacy với tên 3 từ
đã lưu theo đúng phiên bản. Không sửa module/nguồn/manifest cũ để đổi nghĩa
queue lịch sử. Review V15 có tiêu chí hai từ riêng, vẫn pending chưa bảnngữ duyệt.

```powershell
python -X utf8 -m unittest discover -s tests -p "test_thai_v15_two_word_names.py" -v
```

THAI_V14_FORM_ADDRESS_README.md mô tả cách tách hai dòng địa chỉ vẫn dùng;
những đoạn ghi 50% tên 3 từ trong tài liệu cũ là lịch sử, không áp dụng V15.
