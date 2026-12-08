import random
from pathlib import Path

from portable_paths import module_file

OUTPUT_FILE = module_file("UZBEKISTAN.txt")

name_titles = [
    "U", "Daw", "Ma", "Ko", "Mg"
]

name_parts = [
    "Aung", "Kyaw", "Min", "Htet", "Zaw", "Tun", "Win", "Naing", "Soe", "Thu",
    "Myo", "Thura", "Ye", "Lwin", "Phyo", "Hein", "Nanda", "Thet", "Wai", "Yan",
    "Su", "May", "Ei", "Nandar", "Thiri", "Moe", "Khin", "Hlaing", "Mon", "Yamin"
]

cities = [
    "Yangon", "Mandalay", "Naypyidaw", "Mawlamyine", "Bago", "Pathein",
    "Monywa", "Taunggyi", "Sittwe", "Meiktila", "Pyay", "Myitkyina",
    "Lashio", "Hpa-An", "Magway", "Dawei", "Pakokku", "Kalay",
    "Loikaw", "Hakha"
]

districts = [
    "Kyauktada Township", "Latha Township", "Pabedan Township", "Bahan Township",
    "Sanchaung Township", "Kamayut Township", "Hlaing Township", "Mayangone Township",
    "Ahlone Township", "Tamwe Township", "Dagon Township", "Chanayethazan Township",
    "Aungmyethazan Township", "Maha Aungmye Township", "Pyigyidagun Township",
    "Zabuthiri Township", "Pobbathiri Township", "Ottara Thiri Township",
    "Mingala Taungnyunt Township", "Thingangyun Township"
]

street_formats = [
    "{road} Road, Ward {ward}",
    "{road} Street, Quarter {quarter}",
    "Lane {lane}, {road} Road",
    "Block {block}, {road} Street",
    "Ward {ward}, {township_area}",
    "Quarter {quarter}, Lane {lane}"
]

roads = [
    "Bogyoke Aung San", "Anawrahta", "Maha Bandula", "Pyay", "Kabar Aye Pagoda",
    "Inya", "University Avenue", "Strand", "Merchant", "Pansodan",
    "Shwe Bon Thar", "Bo Aung Kyaw", "U Wisara", "Bagaya", "Thiri Mingalar",
    "78th", "35th", "26th", "Manaw Hari", "Yadanar"
]

township_areas = [
    "Shwe Gon Daing", "Hledan", "Myaynigone", "Tarmwe Lay", "Thingangyun",
    "South Okkalapa", "North Okkalapa", "Dagon Myothit", "Chan Mya Thazi",
    "Maha Myaing", "Aung Pin Lal", "Shwe Kyar Pin", "Zay Yar Thiri",
    "Pyinmana", "Tatkon"
]

house_prefixes = [
    "House", "Room", "Apartment", "Building", "Residence", "Unit", "Flat"
]

postal_codes = [
    "11181", "11182", "11183", "11191", "11201", "11211", "11221",
    "05011", "05012", "05013", "05021", "15011", "15012", "17011",
    "13011", "06011", "07011", "08011", "09011", "10011", "12011",
    "14011", "16011", "18011"
]

def generate_name():
    title = random.choice(name_titles)
    part_count = random.randint(2, 4)
    parts = random.sample(name_parts, part_count)
    return f"{title} {' '.join(parts)}"

def generate_records(total=10000):
    records = set()

    while len(records) < total:
        name = generate_name()
        city = random.choice(cities)
        district = random.choice(districts)

        street = random.choice(street_formats).format(
            road=random.choice(roads),
            ward=random.randint(1, 30),
            quarter=random.randint(1, 20),
            lane=random.randint(1, 99),
            block=random.choice(["A", "B", "C", "D", "E", "F"]),
            township_area=random.choice(township_areas)
        )

        house = f"{random.choice(house_prefixes)} {random.randint(1, 999)}/{random.randint(1, 99)}"
        postal_code = random.choice(postal_codes)

        record = (
            "Myanmar",
            name,
            city,
            district,
            street,
            house,
            postal_code
        )

        records.add(record)

    return list(records)

def save_records(records, file_path):
    path = Path(file_path)
    path.parent.mkdir(parents=True, exist_ok=True)

    with open(path, "w", encoding="utf-8") as file:
        for index, record in enumerate(records):
            file.write("\n".join(record))

            # Không tạo dòng trống giữa các bộ
            if index < len(records) - 1:
                file.write("\n")

    print(f"Đã tạo {len(records)} bộ dữ liệu.")
    print(f"File đã được lưu tại: {path}")

if __name__ == "__main__":
    random.seed()
    data = generate_records(10000)
    save_records(data, OUTPUT_FILE)
