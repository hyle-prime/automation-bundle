(() => {
  'use strict';
  // Scoring rules from the supplied 583-link analyzer. A rule score is not a success probability.
  // No training URLs, labels, historical rate claims or known-link lookup are bundled.
  // rawLinks.ts SHA-256: 2548a3aa6ec64ee44639effbebb74ef53dee66ea9b4556463f6680336aeba01d
  // linkAnalyzer.ts SHA-256: f11501c3d21199517fb88145c559376f0ebd26c417bbf85ea24705d310451402
  const RULES=[[(p) => ['1', '3'].includes(p.token[4]) && ['3', '7', '9'].includes(p.token[19]),(p) => ['2', '8'].includes(p.token[8]) && ['3', '6', '7'].includes(p.token[17]),(p) => ['512', '06a', '3cf', '4eb'].some((s) => p.token.includes(s)),(p) => ['2', '6', '8'].includes(p.token[8]) && ['3', '7'].includes(p.token[17]),(p) => ['1', 'c'].includes(p.token[0]) && ['3', '8', '9'].includes(p.token[15]),(p) => ['1', 'c'].includes(p.token[4]) && ['0', '1', '6', 'c'].includes(p.token[6]),(p) => ['b', 'c'].includes(p.token[4]) && ['3', '5', '6'].includes(p.token[7]),(p) => ['7', 'c'].includes(p.token[5]) && ['8', 'b'].includes(p.token[29]),(p) => ['3', '6'].includes(p.token[6]) && ['7', 'e'].includes(p.token[29]),(p) => ['0', '7'].includes(p.token[23]) && ['4', '6'].includes(p.token[28]),(p) => ['1', 'f'].includes(p.token[0]) && ['6', '9', 'b', 'c'].includes(p.token[29]),(p) => ['b', 'f'].includes(p.token[0]) && ['1', '8', '9', 'b'].includes(p.token[29]),(p) => ['6', 'c'].includes(p.token[1]) && ['6', '8', 'f'].includes(p.token[17]),(p) => ['6', 'e'].includes(p.token[6]) && ['9', 'b'].includes(p.token[11]),(p) => ['c4', '04', '4c'].some((suf) => p.token.endsWith(suf)),(p) => p.token[5] === 'c' && p.token[29] === 'b',(p) => (p.token[5] === '9' && p.token[29] === 'e') || (p.token[7] === '6' && p.token[21] === '0'),(p) => (p.token[8] === '6' && p.token[27] === 'c') || (p.token[21] === '0' && p.token[23] === '1'),(p) => p.token.startsWith('7e'),(p) => p.token.startsWith('f6') || p.token.startsWith('f30'),(p) => p.token.includes('907'),(p) => ['4672', '5865', 'c4a7', 'e5d7', '7e48', '6bf7', 'bb41'].some((s) => p.token.includes(s)),(p) => ['11', 'a0', '0af', '768'].some((pre) => p.token.startsWith(pre)),(p) => p.query === 'source=chatgpt_web_me' ||
            p.query ===
                'source=chatgpt_web_merged&price_interval=month&promo_campaign=team-1-month-free'],[(p) => p.token[29] === 'b',(p) => p.token[19] === '9',(p) => p.token[11] === 'b',(p) => p.token[17] === '3',(p) => ['bbb', 'ddd', '444'].some((t) => p.token.includes(t)),(p) => p.digitCount >= 23],[(p) => p.token[16] === '8' && ['2', '5', '8', 'f'].includes(p.token[1]),(p) => p.token[16] === '8' && ['0', '3', '6', 'a'].includes(p.token[19]),(p) => ['8', 'a'].includes(p.token[16]) && ['6', 'c'].includes(p.token[23]),(p) => ['4', 'b'].includes(p.token[3]) && ['1', '3', '4', 'f'].includes(p.token[10]),(p) => ['7', '8'].includes(p.token[3]) && ['1', '4', '9', 'a'].includes(p.token[30]),(p) => p.token[16] === '8' && ['1', '8', 'c', 'e'].includes(p.token[28]),(p) => ['364', '668', '785', 'a8f', 'c4b', '2ee', '95c', 'a53', '76c', '098', 'c8e', 'd91'].some((s) => p.token.includes(s)),(p) => ['62', '87', '05', 'dc'].some((pre) => p.token.startsWith(pre)) ||
            ['b6', 'dd'].some((suf) => p.token.endsWith(suf)),(p) => ['222', 'eee', '000', '555', '666'].some((t) => p.token.includes(t)),(p) => p.query.includes('numSeats=5') || p.query.includes('business_trial=')],[(p) => p.token[15] === 'd' || p.token[4] === '0',(p) => p.token[1] === '2' || p.token[18] === '6']];
function calcShannonEntropy(str) {
    if (!str)
        return 0;
    const freq = {};
    for (const ch of str) {
        freq[ch] = (freq[ch] || 0) + 1;
    }
    let entropy = 0;
    const len = str.length;
    for (const count of Object.values(freq)) {
        const p = count / len;
        entropy -= p * Math.log2(p);
    }
    return Number(entropy.toFixed(3));
}

  function parseSingleLink(rawLine, id = 0) {
    const trimmed = rawLine.trim();
    const isSuccess = /\s+X$/i.test(trimmed);
    const url = trimmed.replace(/\s+X$/i, '').trim();
    const urlRegex = /^(https?:\/\/)([^/?#]+)(\/checkout\/openai_llc\/oaics_)([0-9a-fA-F]+)(?:\?(.*))?$/;
    const match = url.match(urlRegex);
    const protocol = match ? match[1] : '';
    const domain = match ? match[2] : '';
    const pathPrefix = match ? match[3] : '';
    const token = match ? match[4].toLowerCase() : '';
    const query = match && match[5] ? match[5] : '';
    const segments = token.length === 32
        ? [
            token.slice(0, 8),
            token.slice(8, 12),
            token.slice(12, 16),
            token.slice(16, 20),
            token.slice(20, 32),
        ]
        : ['', '', '', '', ''];
    const uuidFormatted = token.length === 32 ? `${segments[0]}-${segments[1]}-${segments[2]}-${segments[3]}-${segments[4]}` : token;
    const queryParams = {};
    const paramOrder = [];
    if (query) {
        for (const part of query.split('&')) {
            const [k, v = ''] = part.split('=');
            if (k) {
                queryParams[k] = v;
                paramOrder.push(k);
            }
        }
    }
    const digitCount = (token.match(/[0-9]/g) || []).length;
    const letterCount = (token.match(/[a-f]/g) || []).length;
    const uniqueChars = new Set(token.split('')).size;
    const hexSum = token
        .split('')
        .reduce((acc, c) => acc + (/[0-9a-f]/.test(c) ? parseInt(c, 16) : 0), 0);
    let adjacentRepeats = 0;
    for (let i = 0; i < token.length - 1; i++) {
        if (token[i] === token[i + 1])
            adjacentRepeats++;
    }
    const tripleRepeats = [];
    for (const ch of '0123456789abcdef') {
        const t = ch + ch + ch;
        if (token.includes(t))
            tripleRepeats.push(t);
    }
    const isStandardPlusQuery = query === 'source=chatgpt_web_merged&promo_campaign=plus-1-month-free';
    const isTruncatedQuery = query === 'source=chatgpt_web_me';
    const isValidFormat = protocol === 'https://' &&
        domain === 'chatgpt.com' &&
        pathPrefix === '/checkout/openai_llc/oaics_' &&
        token.length === 32 &&
        /^[0-9a-f]{32}$/.test(token) &&
        token[12] === '4' &&
        ['8', '9', 'a', 'b'].includes(token[16]);
    return {
        id,
        rawLine: trimmed,
        url,
        isSuccess,
        protocol,
        domain,
        pathPrefix,
        token,
        uuidFormatted,
        segments,
        versionChar: token[12] || '',
        variantChar: token[16] || '',
        query,
        queryParams,
        paramOrder,
        urlLength: url.length,
        tokenLength: token.length,
        digitCount,
        letterCount,
        uniqueChars,
        hexSum,
        adjacentRepeats,
        tripleRepeats,
        shannonEntropy: calcShannonEntropy(token),
        isStandardPlusQuery,
        isTruncatedQuery,
        isValidFormat,
    };
}
  function gradeCheckoutUrl(value){
 let url;
 try{url=new URL(String(value||''));}catch(_){return null;}
 if(url.protocol!=='https:'||url.hostname!=='chatgpt.com'||url.username||url.password||(url.port&&url.port!=='443')
  ||!/^\/checkout\/openai_llc\/oaics_[0-9a-fA-F]{32}\/?$/.test(url.pathname))return null;
 const parsed=parseSingleLink(String(value));
 // Preserve exact source parsing; non-canonical URLs rejected by its parser are not selected.
 if(!parsed.isValidFormat)return {score:5,tier:'D',identifier:url.pathname.match(/oaics_([0-9a-fA-F]{32})/)[1].toLowerCase(),redFlagCount:1};
 const [success,positive,hard,soft]=RULES.map(group=>group.filter(test=>test(parsed)).length);
 let tier,score;
 if(success>=1&&hard===0&&soft===0){tier='S';score=Math.min(100,90+success*4+positive*2);}
 else if(hard>=2||(hard>=1&&soft>=1)){tier='D';score=Math.max(8,25-hard*8-soft*5);}
 else if(hard===1){tier='C';score=32;}
 else if((success>=1&&soft>=1)||(positive>=2&&soft===0)||(positive>=1&&soft===0&&parsed.digitCount>=21)){
  tier='A';score=Math.min(88,74+success*6+positive*4);
 }else if(soft>=1){tier='C';score=38;}
 else{tier='B';score=55+positive*5;}
 return {score,tier,identifier:parsed.token,redFlagCount:hard+soft};
}
  globalThis.__SAF_CHECKOUT_GRADE__=Object.freeze({gradeCheckoutUrl});
})();
