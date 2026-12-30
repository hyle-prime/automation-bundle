(() => {
  'use strict';
  // Scoring rules from the supplied 413-link engine. Numeric score is a rule score, not a probability.
  // No training URLs, outcome labels, historical percentages or known-link lookup are bundled.
  // linksData.ts SHA-256: 3edfb67c4abe8d3a51f9088e72230868faf3890625f02b33bdbf972b3f6b3036
  // scoringEngine.ts SHA-256: 10bb14bdb4021281615bb8a281da4741a392c896eae3b7357e5dc675723784de
  const PURE_SUCCESS_3GRAMS_4PLUS=["14e","c72","7ea","2b8","089","b74","91f","9fd","4f3","820"];
  const PURE_SUCCESS_3GRAMS_3=["239","243","399","460","512","580","660","907","ffc","74a","8e9","b7c","7ca","b13","cdf","9c0","6f8","06a","cf5","2f3","1f8","d97","45a","ddd","e84","b8f","3ce","036","84f","b8d","26f","3c9","6cf","3d9","31f","ec6","8d4","86d","32b","3f9","1ba","f36","d07"];
  const PURE_SUCCESS_PREFIX2_STRONG=["67","76","50","30","0c","7e","0b","d3","f3"];
  const PURE_SUCCESS_SUFFIX2_STRONG=["04","8e","f9","6e","7a","c4","d1","d7","a0","78","4c","0d"];
  const PURE_SUCCESS_PREFIX2_WEAK=["60","14","ac","49","a0","e9","59","7f","11","f6","0e","95","8b","c6","5c","ea","c5","0f","ad","1d","d5"];
  const PURE_SUCCESS_SUFFIX2_WEAK=["0f","26","4b","85","5c","d8","ce","34","1f","f1","c5","a1","e7","a2","5e","25","f8","62","31","a8","58","91","0c"];
  const PURE_FAIL_3GRAMS_HEAVY=["ee2","34b","dd0","a8f","f40","ca3","247","328","840","fb5","2cb","1cc","a7c","ca7","c54","034"];
  const PURE_FAIL_3GRAMS_MEDIUM=["1ac","4ca","4d6","4b2","5d4","a04","4ed","39f","949","995","560","f41","142","2c4"];
  const PURE_FAIL_PREFIX2_STRONG=["a5","40","90","27","05","43","de","83","9a","f5"];
  const PURE_FAIL_SUFFIX2_STRONG=["b3","0b","ec","a9","24","b6","71","b5"];
  const RULES=[[d => PURE_SUCCESS_3GRAMS_3.some(sub => d.hex.includes(sub)),d => PURE_SUCCESS_3GRAMS_4PLUS.some(sub => d.hex.includes(sub)),d => PURE_SUCCESS_SUFFIX2_STRONG.includes(d.hex.slice(30, 32)),d => ['f7', 'dd', 'd8', '14', 'fe', '09'].some(sub => d.seg4.includes(sub)),d => PURE_SUCCESS_PREFIX2_STRONG.includes(d.hex.slice(0, 2)),d => ['b8', '8c', '3d'].some(sub => d.seg2.includes(sub)),d => d.hex[1] === '0' && ['2', '4', '6'].includes(d.hex[28]),d => d.hex[6] === '6' && ['1', '6', '7', 'e'].includes(d.hex[19]),d => d.hex[2] === 'e' && ['2', 'b', 'c', 'f'].includes(d.hex[11]),d => d.hex[17] === '1' && ['2', '3', '4', 'd'].includes(d.hex[26]),d => d.hex.includes('f7') && d.hex[6] === '6',d => d.hex[5] === 'c' && d.hex[29] === 'b',d => d.hex[17] === '1' && d.hex[25] === 'e',d => d.hex.includes('10') && d.hex[15] === 'b',d => d.hex.includes('3c') && d.hex[20] === '0',d => d.hex.includes('4e') && d.hex[8] === '6',d => d.hex.includes('b8') && d.hex[15] === '2',d => d.hex.slice(15, 17) === '59',d => d.hex.slice(4, 6) === '10',d => d.hex.includes('14e'),d => d.hex.includes('c72'),d => d.hex.startsWith('67'),d => d.hex.slice(12, 15) === '418',d => d.hex.slice(17, 19) === 'dd',d => d.hex.startsWith('76'),d => d.hex.endsWith('04'),d => d.hex.includes('ddd'),d => d.maxDigitRun === 2 || d.maxDigitRun === 14],[d => PURE_SUCCESS_PREFIX2_WEAK.includes(d.hex.slice(0, 2)),d => PURE_SUCCESS_SUFFIX2_WEAK.includes(d.hex.slice(30, 32)),d => d.queryType === 'TEAM_NO_SEATS',d => d.queryType === 'TRUNCATED_ME'],[d => PURE_FAIL_3GRAMS_HEAVY.some(sub => d.hex.includes(sub)),d => PURE_FAIL_3GRAMS_MEDIUM.some(sub => d.hex.includes(sub)),d => PURE_FAIL_PREFIX2_STRONG.includes(d.hex.slice(0, 2)),d => ['19', '09', 'd8', 'cb', 'b8'].includes(d.hex.slice(15, 17)),d => PURE_FAIL_SUFFIX2_STRONG.includes(d.hex.slice(30, 32)),d => ['8a', 'bc', 'a5', '85'].includes(d.hex.slice(16, 18)),d => d.hex[16] === '9' && (d.hex[21] === '6' || d.hex[29] === 'f'),d => d.hex[16] === '8' && (d.hex[21] === '8' || d.hex[31] === '5'),d => ['eee', '222', '666', '555', '000'].some(t => d.hex.includes(t)),d => d.digitsCount <= 15 || d.digitsCount >= 27,d => d.doublets.length === 6,d => d.queryType === 'TEAM_5_SEATS' || d.hasUppercaseInQuery],[d => d.digitsCount === 24,d => d.hex[31] === '1' || d.hex[31] === '4',d => ['1', '6', '7', '0'].includes(d.hex[0]),d => d.hex.includes('bb') || d.hex.includes('22'),d => d.uuidVariantChar === 'b'],[d => d.hex[31] === '6' || d.hex[31] === 'b',d => ['b', '4', '9'].includes(d.hex[0]),d => d.hex.includes('cc'),d => d.uuidVariantChar === '8']];
  function parseSingleUrl(rawInput, id = 0) {
    const trimmed = rawInput.trim();
    if (!trimmed)
        return null;
    const isSuccess = trimmed.endsWith(' X') || trimmed.endsWith('\tX');
    const url = isSuccess ? trimmed.slice(0, -2).trim() : trimmed;
    const match = url.match(/^(https?:\/\/)([^/]+)(\/checkout\/openai_llc\/)(oaics_)([0-9a-fA-F]+)(?:\?(.*))?$/);
    const protocol = match ? match[1] : (url.startsWith('https://') ? 'https://' : 'unknown');
    const domain = match ? match[2] : 'chatgpt.com';
    const pathPrefix = match ? match[3] : '/checkout/openai_llc/';
    const tokenPrefix = match ? match[4] : 'oaics_';
    // Fallback extraction if user pastes just the oaics_... or full url
    let hex = '';
    let query = '';
    if (match) {
        hex = match[5].toLowerCase();
        query = match[6] || '';
    }
    else {
        const m2 = url.match(/oaics_([0-9a-fA-F]{32})(?:\?(.*))?/);
        if (m2) {
            hex = m2[1].toLowerCase();
            query = m2[2] || '';
        }
        else if (/^[0-9a-fA-F]{32}$/.test(url)) {
            hex = url.toLowerCase();
            query = 'source=chatgpt_web_merged&promo_campaign=plus-1-month-free';
        }
        else {
            return null;
        }
    }
    let queryType = 'OTHER';
    if (query === 'source=chatgpt_web_merged&promo_campaign=plus-1-month-free') {
        queryType = 'PLUS_STD';
    }
    else if (query === 'source=chatgpt_web_merged&price_interval=month&promo_campaign=team-1-month-free&numSeats=5') {
        queryType = 'TEAM_5_SEATS';
    }
    else if (query === 'source=chatgpt_web_merged&price_interval=month&promo_campaign=team-1-month-free') {
        queryType = 'TEAM_NO_SEATS';
    }
    else if (query === 'source=chatgpt_web_me') {
        queryType = 'TRUNCATED_ME';
    }
    const seg1 = hex.slice(0, 8);
    const seg2 = hex.slice(8, 12);
    const seg3 = hex.slice(12, 16);
    const seg4 = hex.slice(16, 20);
    const seg5 = hex.slice(20, 32);
    const digitsCount = (hex.match(/[0-9]/g) || []).length;
    const lettersCount = hex.length - digitsCount;
    const hexVals = hex.split('').map(c => parseInt(c, 16) || 0);
    const hexSum = hexVals.reduce((a, b) => a + b, 0);
    const distinctCharsCount = new Set(hex.split('')).size;
    const doublets = [];
    for (let i = 0; i < hex.length - 1; i++) {
        if (hex[i] === hex[i + 1])
            doublets.push(hex[i] + hex[i + 1]);
    }
    const triplets = [];
    for (let i = 0; i < hex.length - 2; i++) {
        if (hex[i] === hex[i + 1] && hex[i] === hex[i + 2])
            triplets.push(hex.slice(i, i + 3));
    }
    const maxDigitRun = Math.max(...(hex.match(/[0-9]+/g) || ['']).map(s => s.length));
    const maxLetterRun = Math.max(...(hex.match(/[a-f]+/g) || ['']).map(s => s.length));
    const hasUppercaseInQuery = /[A-Z]/.test(query);
    return {
        id,
        rawLine: trimmed,
        url,
        isSuccess,
        protocol,
        domain,
        pathPrefix,
        tokenPrefix,
        hex,
        query,
        urlLength: url.length,
        queryType,
        seg1,
        seg2,
        seg3,
        seg4,
        seg5,
        uuidVersionChar: hex[12] || '',
        uuidVariantChar: hex[16] || '',
        digitsCount,
        lettersCount,
        hexSum,
        distinctCharsCount,
        doublets,
        triplets,
        maxDigitRun,
        maxLetterRun,
        hasUppercaseInQuery,
    };
}
  function gradeCheckoutUrl(value){
 let url;
 try{url=new URL(String(value||''));}catch(_){return null;}
 if(url.protocol!=='https:'||url.hostname!=='chatgpt.com'||url.username||url.password
  ||(url.port&&url.port!=='443')||!/^\/checkout\/openai_llc\/oaics_[0-9a-fA-F]{32}\/?$/.test(url.pathname))return null;
 const parsed=parseSingleUrl(String(value));
 if(!parsed)return null;
 const formatErrors=(parsed.protocol!=='https://'?1:0)+(parsed.domain!=='chatgpt.com'?1:0)
  +(!/^[0-9a-f]{32}$/.test(parsed.hex)?1:0)+(parsed.uuidVersionChar!=='4'?1:0)
  +(!['8','9','a','b'].includes(parsed.uuidVariantChar)?1:0);
 const [strongS,weakS,pureF,refPos,refNeg]=RULES.map(group=>group.filter(predicate=>predicate(parsed)).length);
 let tier='B',score=50;
 if(formatErrors){tier='D';score=5;}
 else if((strongS>=1||weakS>=2)&&pureF===0&&(strongS>=2||refNeg===0)){
  tier='S';score=Math.min(100,88+strongS*4+weakS*2+refPos);
 }else if(((strongS>=1||weakS>=1)&&pureF===0)||(pureF===0&&refPos>=3&&refNeg===0)){
  tier='A';score=Math.min(87,74+strongS*5+weakS*4+refPos*2-refNeg*2);
 }else if(pureF>=2||(pureF===1&&refNeg>=1)||parsed.queryType==='TEAM_5_SEATS'||parsed.hasUppercaseInQuery){
  tier='D';score=Math.max(2,22-pureF*8-refNeg*4);
 }else if(pureF===1||(refNeg>=3&&refPos===0)){
  tier='C';score=Math.max(25,38-pureF*8-refNeg*3+refPos*2);
 }else{score=Math.max(42,Math.min(70,52+refPos*4-refNeg*4));}
 return {score,tier,identifier:parsed.hex,redFlagCount:pureF+formatErrors};
}
  globalThis.__SAF_CHECKOUT_GRADE__=Object.freeze({gradeCheckoutUrl});
})();
