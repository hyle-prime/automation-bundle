import random
from pathlib import Path

from portable_paths import module_file

OUTPUT_FILE = module_file("UZBEKISTAN.txt")

last_names = [
    "Sato", "Suzuki", "Takahashi", "Tanaka", "Watanabe", "Ito", "Yamamoto",
    "Nakamura", "Kobayashi", "Kato", "Yoshida", "Yamada", "Sasaki", "Yamaguchi",
    "Matsumoto", "Inoue", "Kimura", "Hayashi", "Shimizu", "Saito", "Yamazaki",
    "Mori", "Abe", "Ikeda", "Hashimoto", "Yamashita", "Ishikawa", "Nakajima",
    "Maeda", "Fujita", "Ogawa", "Goto", "Okada", "Hasegawa", "Murakami",
    "Kondo", "Ishii", "Sakamoto", "Endo", "Aoki", "Fujii", "Nishimura",
    "Fukuda", "Ota", "Miura", "Fujiwara", "Okamoto", "Matsuda", "Nakagawa"
]

first_names = [
    "Haruto", "Yuto", "Sota", "Yuki", "Hayato", "Haruki", "Ryusei", "Koki",
    "Sora", "Riku", "Kaito", "Daiki", "Ren", "Takumi", "Kenta", "Shota",
    "Yuma", "Kosuke", "Naoki", "Tatsuya", "Hiroshi", "Kenji", "Takashi",
    "Satoshi", "Daisuke", "Masato", "Akira", "Osamu", "Toru", "Makoto",
    "Yui", "Aoi", "Hina", "Yuna", "Sakura", "Mei", "Rin", "Hana", "Mio",
    "Akari", "Riko", "Yuka", "Misaki", "Ayaka", "Haruka", "Nanami", "Saki"
]

# Gộp "Tỉnh - Thành phố" vào trường city để giữ đúng 7 dòng mà vẫn đa dạng
cities = [
    "Tokyo, Shinjuku", "Tokyo, Shibuya", "Tokyo, Setagaya", "Osaka, Osaka",
    "Osaka, Sakai", "Kanagawa, Yokohama", "Kanagawa, Kawasaki", "Aichi, Nagoya",
    "Saitama, Saitama", "Chiba, Funabashi", "Hyogo, Kobe", "Hokkaido, Sapporo",
    "Fukuoka, Fukuoka", "Kyoto, Kyoto", "Hiroshima, Hiroshima", "Miyagi, Sendai",
    "Niigata, Niigata", "Shizuoka, Shizuoka", "Okayama, Okayama", "Nara, Nara"
]

districts = [
    "Honcho", "Sakuragaoka", "Asahi-cho", "Midori-ku", "Higashi-ku", "Nishi-ku",
    "Minami-ku", "Kita-ku", "Chuo-ku", "Wakaba-ku", "Hikarigaoka", "Tsurumi-ku",
    "Hanazono", "Aoba-ku", "Sakae", "Izumi-ku", "Kasuga", "Fujimi", "Yagumo", "Naka-ku"
]

street_formats = [
    "{ward} {chome}-chome {banchi}-{go}",
    "{ward} {chome}-{banchi}-{go}",
    "{ward}-cho {chome}-chome {banchi}",
    "Oaza {ward} {banchi}",
    "{ward} {banchi}-{go}"
]

wards = [
    "Sakura", "Fuji", "Midori", "Asahi", "Honmachi", "Shinmachi", "Ekimae",
    "Kamiya", "Matsubara", "Hikari", "Tsukimino", "Wakaba", "Kasuga", "Hanazono"
]

house_prefixes = [
    "Mansion", "Apartment", "Heights", "Corpo", "Residence",
    "Court", "House", "Biru", "Terrace"
]


def generate_records(total=10000):
    records = set()

    while len(records) < total:
        name = f"{random.choice(first_names)} {random.choice(last_names)}"
        city = random.choice(cities)
        district = random.choice(districts)
        street = random.choice(street_formats).format(
            ward=random.choice(wards),
            chome=random.randint(1, 9),
            banchi=random.randint(1, 50),
            go=random.randint(1, 30),
        )
        house = f"{random.choice(house_prefixes)} {random.randint(101, 1205)}"

        # Mã bưu điện Nhật dạng NNN-NNNN.
        postal_code = f"{random.randint(100, 999)}-{random.randint(1000, 9999)}"
        record = (
            "Japan",
            name,
            city,
            district,
            street,
            house,
            postal_code,
        )
        records.add(record)

    return list(records)


def save_records(records, file_path):
    path = Path(file_path)
    path.parent.mkdir(parents=True, exist_ok=True)

    with open(path, "w", encoding="utf-8") as file:
        for index, record in enumerate(records):
            file.write("\n".join(record))

            if index < len(records) - 1:
                file.write("\n")

    print(f"Đã tạo {len(records)} bộ dữ liệu.")
    print(f"File đã được lưu tại: {path}")


if __name__ == "__main__":
    random.seed()
    data = generate_records(10000)
    save_records(data, OUTPUT_FILE)
