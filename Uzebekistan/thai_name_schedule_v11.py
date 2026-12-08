"""Four explicit synthetic layouts; source spellings remain intact.

Distinctive means longer source components are preferred within complete cycles.
It does not claim population rarity, registered identities or native approval.
"""
from collections import Counter
from dataclasses import dataclass
from functools import lru_cache
import hashlib
from pathlib import Path
import random

import thai_legacy as legacy
import thai_name_policy_v2 as policy
from thai_name_schedule_v10 import multi_surname_pool

LAYOUTS = ("two_word", "title_given_family", "given_middle_family", "given_compound_family")
STYLE = "longer_source_components_cycle_diversity_v1"
TITLE_BASIS = "pinned_source_asset_category_synthetic_not_verified_identity"
MIDDLE_EVIDENCE = "source_given_token_assigned_synthetic_middle_not_registered"


@dataclass(frozen=True)
class NameParts:
    given_name: str
    additional_name: str
    family_name: str
    title: str = ""
    name_layout: str = "two_word"

    @property
    def identity_name(self):
        return " ".join(x for x in (self.given_name,self.additional_name,self.family_name) if x)

    @property
    def name(self):
        return " ".join(x for x in (self.title,self.identity_name) if x)


def layout_quotas(total, percent=50):
    n2,n3 = legacy.name_quotas(total,percent)
    compound = n3 // 10
    title = (n3-compound) // 2
    return dict(zip(LAYOUTS,(n2,title,n3-compound-title,compound)))


@lru_cache(maxsize=16)
def _given_categories(source_paths):
    # Only supplied source assets, verified by the pinned legacy loader, qualify.
    by_name={Path(p).name:Path(p) for p in source_paths}
    categories={}
    for filename,category in (("female_names_th.txt","female"),("male_names_th.txt","male")):
        if filename not in by_name:
            raise legacy.GenerationError("Thiếu nguồn phân loại tên để chọn danh xưng.")
        path=by_name[filename]
        expected={name:sha for name,sha,_ in legacy.NAME_CORPUS_ASSETS}[filename]
        if legacy.sha256_file(path) != expected:
            raise legacy.GenerationError("Checksum nguồn phân loại danh xưng không khớp.")
        categories[category]=frozenset(path.read_text(encoding="utf-8-sig").splitlines())
    return categories


def title_for(given,corpus):
    categories=_given_categories(tuple(corpus.source_paths))
    female=given in categories["female"]
    male=given in categories["male"]
    if not female and not male:
        raise legacy.GenerationError("Tên dùng danh xưng không có trong nguồn male/female đã pin.")
    if female and male:
        female=hashlib.sha256(given.encode("utf8")).digest()[0]%2==0
    return "นางสาว" if female else "นาย"


def active_pools(corpus,percent,minimum):
    percent=legacy.parse_three_token_percent(percent)
    policy.validate_pool(corpus)
    if type(minimum) is not int or minimum<1:
        raise legacy.GenerationError("Ngưỡng họ phải là integer dương.")
    single=tuple(s for s in legacy.long_surname_pool(corpus,1) if len(s)>=minimum) if corpus.surnames else ()
    multi=multi_surname_pool(corpus,minimum) if percent>0 else ()
    return single+multi


def preferred_cycle(pool,total,rng):
    if total and not pool:
        raise legacy.GenerationError("Kho tên/họ được yêu cầu rỗng tại ngưỡng đã chọn.")
    result=[]
    while len(result)<total:
        cycle=list(pool)
        rng.shuffle(cycle)
        cycle.sort(key=len,reverse=True)  # Stable sort preserves seeded tie order.
        result.extend(cycle[:total-len(result)])
    return result


def _cycles(values,pool):
    allowed=set(pool)
    if values and (not pool or any(v not in allowed for v in values)):
        raise legacy.GenerationError("Thành phần tên nằm ngoài kho đã lọc.")
    for start in range(0,len(values),len(pool) or 1):
        part=values[start:start+len(pool)]
        if len(set(part))!=len(part):
            raise legacy.GenerationError("Thành phần tên lặp trước khi dùng hết chu kỳ.")


def validate_part(part,corpus,single=None,multi=None,*,given=None):
    given=set(corpus.first_names) if given is None else given
    single=set(corpus.surnames) if single is None else single
    multi=set(corpus.exact_two_token_surnames) if multi is None else multi
    if part.name_layout not in LAYOUTS or part.given_name not in given:
        raise legacy.GenerationError("Sai cấu trúc tên hoặc tên riêng ngoài kho.")
    compound=part.name_layout=="given_compound_family"
    middle=part.name_layout=="given_middle_family"
    titled=part.name_layout=="title_given_family"
    if part.family_name not in (multi if compound else single):
        raise legacy.GenerationError("Họ phải nguyên vẹn từ đúng kho của cấu trúc tên.")
    if middle:
        if part.additional_name not in given or part.additional_name in (part.given_name,part.family_name):
            raise legacy.GenerationError("Tên đệm phải là token nguồn riêng, khác tên riêng/họ.")
    elif part.additional_name!="":
        raise legacy.GenerationError("Cấu trúc này không có tên đệm.")
    if (titled and part.title!=title_for(part.given_name,corpus)) or (not titled and part.title!=""):
        raise legacy.GenerationError("Danh xưng không khớp vai trò/nhóm nguồn tên.")
    if part.given_name==part.family_name or len(part.name.split(" ")) != (2 if part.name_layout=="two_word" else 3):
        raise legacy.GenerationError("Số từ hoặc thành phần họ tên không hợp lệ.")


def validate_schedule(parts,corpus,percent=50,minimum=1):
    active=active_pools(corpus,percent,minimum)
    single={s for s in active if " " not in s};multi=set(active)-single
    quotas=layout_quotas(len(parts),percent)
    if Counter(p.name_layout for p in parts)!=Counter(quotas):
        raise legacy.GenerationError("Số tên theo cấu trúc không khớp quota của lô.")
    given=set(corpus.first_names)
    for p in parts:
        validate_part(p,corpus,single,multi,given=given)
    _cycles([p.given_name for p in parts],corpus.first_names)
    _cycles([p.family_name for p in parts if p.name_layout!="given_compound_family"],tuple(single))
    _cycles([p.family_name for p in parts if p.name_layout=="given_compound_family"],tuple(multi))
    _cycles([p.additional_name for p in parts if p.additional_name],corpus.first_names)
    if len({p.name for p in parts})!=len(parts) or len({p.identity_name for p in parts})!=len(parts):
        raise legacy.GenerationError("Trùng họ tên hoặc trùng tên cốt lõi khi bỏ danh xưng.")


def build_name_schedule(total,rng,corpus,*,three_token_percent=50,surname_min_codepoints=1):
    quotas=layout_quotas(total,three_token_percent)
    active=active_pools(corpus,three_token_percent,surname_min_codepoints)
    single=tuple(s for s in active if " " not in s)
    multi=tuple(s for s in active if " " in s)
    ns=total-quotas["given_compound_family"]
    nm=quotas["given_middle_family"]
    if ns and not single or quotas["given_compound_family"] and not multi:
        raise legacy.GenerationError("Kho họ của cấu trúc được yêu cầu rỗng tại ngưỡng đã chọn.")
    # Upper bounds exclude no valid ordinary batch; actual collision repair is bounded.
    k=len(corpus.first_names)
    if quotas["given_compound_family"]>k*len(multi) or quotas["two_word"]+quotas["title_given_family"]>k*len(single):
        raise legacy.GenerationError("Không đủ tổ hợp nguồn duy nhất cho cấu hình này.")
    role_seed=rng.getrandbits(128)
    for attempt in range(64):
        local=random.Random(legacy.derived_seed(role_seed,f"structured-distinctive-v1:{attempt}"))
        given=preferred_cycle(corpus.first_names,total,local)
        layouts=[layout for layout in LAYOUTS for _ in range(quotas[layout])]
        local.shuffle(layouts)
        sf=iter(preferred_cycle(single,ns,local));mf=iter(preferred_cycle(multi,quotas["given_compound_family"],local))
        middles=preferred_cycle(corpus.first_names,nm,local)
        middle_indices=[i for i,x in enumerate(layouts) if x=="given_middle_family"]
        families=[next(mf) if layout=="given_compound_family" else next(sf) for layout in layouts]
        failed=False
        single_indices=[i for i,x in enumerate(layouts) if x!="given_compound_family"]
        for j,i in enumerate(single_indices):
            if families[i]==given[i]:
                start=j//len(single)*len(single)
                for other in range(start,min(start+len(single),len(single_indices))):
                    oi=single_indices[other]
                    if other!=j and families[oi]!=given[i] and families[i]!=given[oi]:
                        families[i],families[oi]=families[oi],families[i]
                        break
                else:
                    failed=True
                    break
        if failed:
            continue
        for j,i in enumerate(middle_indices):
            if middles[j] in (given[i],families[i]):
                start=j//k*k
                for other in range(start,min(start+k,len(middles))):
                    oi=middle_indices[other]
                    if other!=j and middles[other] not in (given[i],families[i]) and middles[j] not in (given[oi],families[oi]):
                        middles[j],middles[other]=middles[other],middles[j]
                        break
                else:
                    # A partial cycle (including a one-record middle-name batch)
                    # can draw an unused source token rather than repeat itself.
                    occupied=set(middles[start:min(start+k,len(middles))])
                    replacement=next((token for token in preferred_cycle(corpus.first_names,k,local)
                        if token not in occupied and token not in (given[i],families[i])),None)
                    if replacement is None:
                        failed=True
                        break
                    middles[j]=replacement
        if failed:
            continue
        middle_iter=iter(middles);parts=[]
        for first,family,layout in zip(given,families,layouts):
            parts.append(NameParts(first,next(middle_iter) if layout=="given_middle_family" else "",family,
                title_for(first,corpus) if layout=="title_given_family" else "",layout))
        try:
            validate_schedule(parts,corpus,three_token_percent,surname_min_codepoints)
        except legacy.GenerationError:
            continue
        return parts
    raise legacy.GenerationError("Không lập được lịch tên không trùng sau 64 lần; giảm count hoặc đổi cấu hình.")
