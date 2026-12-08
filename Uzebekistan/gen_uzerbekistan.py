import random
from pathlib import Path

from portable_paths import module_file

OUTPUT_FILE = module_file("UZBEKISTAN.txt")

first_names = [
    "Aziz", "Bekzod", "Sardor", "Jasur", "Dilshod", "Rustam", "Oybek",
    "Ulugbek", "Sherzod", "Akmal", "Farrukh", "Temur", "Bobur", "Sanjar",
    "Jamshid", "Davron", "Shukhrat", "Murod", "Islom", "Alisher",
    "Madina", "Malika", "Dilnoza", "Gulnoza", "Shahnoza", "Sevara",
    "Nargiza", "Zarina", "Nilufar", "Munisa", "Lola", "Feruza",
    "Dildora", "Gulbahor", "Shohista", "Mohira", "Rayhon", "Saida"
]

last_names = [
    "Karimov", "Tursunov", "Rakhimov", "Yusupov", "Nazarov", "Sobirov",
    "Abdullayev", "Kurbanov", "Ismoilov", "Saidov", "Ergashev", "Khodjaev",
    "Usmonov", "Alimov", "Mirzaev", "Khamidov", "Rasulov", "Akramov",
    "Umarov", "Kasimov", "Mamatov", "Sultanov", "Sharipov", "Muminov",
    "Norov", "Zokirov", "Bekmurodov", "Jalilov", "Azimov", "Safarov"
]

states_or_provinces = [
    "Tashkent Region", "Samarkand Region", "Bukhara Region",
    "Namangan Region", "Andijan Region", "Fergana Region",
    "Karakalpakstan", "Qashqadaryo Region", "Surxondaryo Region",
    "Jizzakh Region", "Khorezm Region", "Navoi Region",
    "Sirdaryo Region"
]

cities_by_region = {
    "Tashkent Region": ["Tashkent", "Angren", "Chirchiq", "Bekabad", "Nurafshon"],
    "Samarkand Region": ["Samarkand", "Kattakurgan", "Urgut", "Payariq"],
    "Bukhara Region": ["Bukhara", "Kogon", "Gijduvon", "Romitan"],
    "Namangan Region": ["Namangan", "Chust", "Kosonsoy", "Uchkurgan"],
    "Andijan Region": ["Andijan", "Asaka", "Khanabad", "Shahrixon"],
    "Fergana Region": ["Fergana", "Kokand", "Margilan", "Rishtan"],
    "Karakalpakstan": ["Nukus", "Khujayli", "Beruniy", "Turtkul"],
    "Qashqadaryo Region": ["Qarshi", "Shahrisabz", "Kitab", "Kasbi"],
    "Surxondaryo Region": ["Termez", "Denov", "Sherobod", "Boysun"],
    "Jizzakh Region": ["Jizzakh", "Gagarin", "Dustlik", "Zomin"],
    "Khorezm Region": ["Urgench", "Khiva", "Pitnak", "Gurlan"],
    "Navoi Region": ["Navoi", "Zarafshan", "Karmana", "Uchkuduk"],
    "Sirdaryo Region": ["Gulistan", "Yangiyer", "Sirdaryo", "Shirin"]
}

districts = [
    "Yunusabad District", "Chilanzar District", "Mirabad District",
    "Shaykhontohur District", "Yakkasaray District", "Uchtepa District",
    "Olmazor District", "Sergeli District", "Mirzo Ulugbek District",
    "Bektemir District", "Kogon District", "Urgut District",
    "Payariq District", "Rishtan District", "Asaka District",
    "Chust District", "Kosonsoy District", "Gijduvon District",
    "Shahrisabz District", "Denov District", "Khiva District",
    "Nukus District", "Zangiota District"
]

mahallas = [
    "Navbahor", "Yangi Hayot", "Guliston", "Mustaqillik", "Istiqlol",
    "Do'stlik", "Obod", "Bunyodkor", "Bog'iston", "Chorsu",
    "Samarqand Darvoza", "Ko'kcha", "Shodlik", "Farovon",
    "Nurafshon", "Oltintepa", "Buyuk Ipak Yo'li", "Mevazor",
    "Zarbdor", "Paxtakor", "Yoshlik"
]

streets = [
    "Amir Temur", "Navoi", "Beruniy", "Bobur", "Alisher Navoi",
    "Mustaqillik", "Bunyodkor", "Shota Rustaveli", "Buyuk Ipak Yo'li",
    "Furqat", "Chilonzor", "Oybek", "Nukus", "Samarqand",
    "Afrosiyob", "Istiqlol", "Turkiston", "Yangi Sergeli",
    "Farobiy", "Qoratosh", "Labzak", "Sebzor", "Rakatboshi",
    "Kichik Halqa Yo'li", "Ziyolilar", "Bog'ishamol"
]

massivs = [
    "Chilanzar", "Yunusabad", "Sergeli", "Kuylyuk", "Karasu",
    "Qorasuv", "Olmazor", "Tuzel", "Beshyogoch", "Yangiobod",
    "Katta Chilanzar", "Tinchlik"
]

address_1_formats = [
    "House {house_no}, {street} Street",
    "Apartment {apt_no}, Building {building_no}, {street} Street",
    "Flat {apt_no}, Block {block_no}, {street} Avenue",
    "Residence {house_no}/{unit_no}, {street} Ko'chasi",
    "Unit {unit_no}, Building {building_no}, {street} Road"
]

address_2_formats = [
    "Mahalla {mahalla}, {district}",
    "{district}, Mahalla {mahalla}",
    "Block {block_no}, Mahalla {mahalla}",
    "Massiv {massiv}, {district}",
    "Lane {lane_no}, Mahalla {mahalla}"
]

def generate_postal_code(city):
    postal_prefixes = {
        "Tashkent": "100",
        "Angren": "110",
        "Chirchiq": "111",
        "Bekabad": "112",
        "Samarkand": "140",
        "Bukhara": "200",
        "Namangan": "160",
        "Andijan": "170",
        "Fergana": "150",
        "Kokand": "150",
        "Margilan": "151",
        "Nukus": "230",
        "Qarshi": "180",
        "Termez": "190",
        "Jizzakh": "130",
        "Urgench": "220",
        "Khiva": "220",
        "Navoi": "210",
        "Zarafshan": "211",
        "Gulistan": "120"
    }

    prefix = postal_prefixes.get(city, str(random.randint(100, 239)))
    suffix = random.randint(100, 999)
    return f"{prefix}{suffix}"

def generate_records(total=10000):
    records = set()

    while len(records) < total:
        full_name = f"{random.choice(first_names)} {random.choice(last_names)}"

        state_or_province = random.choice(states_or_provinces)
        city = random.choice(cities_by_region[state_or_province])

        street = random.choice(streets)
        district = random.choice(districts)
        mahalla = random.choice(mahallas)

        address_1 = random.choice(address_1_formats).format(
            house_no=random.randint(1, 999),
            apt_no=random.randint(1, 200),
            building_no=random.randint(1, 80),
            block_no=random.randint(1, 40),
            unit_no=random.randint(1, 99),
            street=street
        )

        address_2 = random.choice(address_2_formats).format(
            mahalla=mahalla,
            district=district,
            block_no=random.randint(1, 50),
            massiv=random.choice(massivs),
            lane_no=random.randint(1, 99)
        )

        postal_code = generate_postal_code(city)

        record = (
            "Uzbekistan",
            full_name,
            state_or_province,
            city,
            address_1,
            address_2,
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
    data = generate_records(500)
    save_records(data, OUTPUT_FILE)
