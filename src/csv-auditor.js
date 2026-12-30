/**
 * Shopify & WooCommerce 商品导入 CSV 零依赖排雷引擎。
 * 完整支持 RFC 4180 CSV 解析（含引号转义与单元格内换行）、UTF-8 BOM、欧式分号分隔、
 * Excel 科学计数法条码损坏、前导零丢失/GTIN Mod-10 校验、欧式逗号小数价格翻百倍、
 * 缺失 Handle/Title/Option、重复 SKU 与编码乱码检测。
 */

const MAX_CSV_BYTES = 5 * 1024 * 1024; // 5 MiB

const SCIENTIFIC_NOTATION_RE = /^[+-]?\d+(?:[.,]\d+)?[eE][+-]?\d+$/;
const EU_DECIMAL_PRICE_RE = /^(?:[$€£¥]?\s*)(\d{1,3}(?:\.\d{3})*,\d{1,2}|\d+,\d{1,2})$/;
const CURRENCY_SYMBOL_RE = /[$€£¥₹]|USD|EUR|GBP/i;
const MOJIBAKE_RE = /\uFFFD|Ã[\u0080-\u00BF]|Â[\u0080-\u00BF]|â€[™œ”–—]|â‚¬/;
const INVALID_HANDLE_RE = /[^a-z0-9-]/;

/**
 * RFC 4180 严格流式状态机 CSV 解析器（记录每条逻辑行对应的 1-based 原始行号）。
 */
function parseCsvRecords(rawText, delimiter = ',') {
    const records = [];
    let currentRow = [];
    let currentField = '';
    let inQuotes = false;
    let rowStartLine = 1;
    let line = 1;
    let unclosedQuoteAtEnd = false;

    for (let i = 0; i < rawText.length; i += 1) {
        const ch = rawText[i];

        if (inQuotes) {
            if (ch === '"') {
                if (rawText[i + 1] === '"') {
                    currentField += '"';
                    i += 1;
                } else {
                    inQuotes = false;
                }
            } else {
                if (ch === '\n') line += 1;
                currentField += ch;
            }
            continue;
        }

        if (ch === '"') {
            if (currentField.length === 0) {
                inQuotes = true;
            } else {
                currentField += ch;
            }
        } else if (ch === delimiter) {
            currentRow.push(currentField);
            currentField = '';
        } else if (ch === '\r') {
            if (rawText[i + 1] === '\n') i += 1;
            currentRow.push(currentField);
            records.push({ lineNumber: rowStartLine, fields: currentRow });
            currentRow = [];
            currentField = '';
            line += 1;
            rowStartLine = line;
        } else if (ch === '\n') {
            currentRow.push(currentField);
            records.push({ lineNumber: rowStartLine, fields: currentRow });
            currentRow = [];
            currentField = '';
            line += 1;
            rowStartLine = line;
        } else {
            currentField += ch;
        }
    }

    if (inQuotes) {
        unclosedQuoteAtEnd = true;
    }

    if (currentField.length > 0 || currentRow.length > 0) {
        currentRow.push(currentField);
        records.push({ lineNumber: rowStartLine, fields: currentRow });
    }

    // 剔除完全空行（尾随空行）
    const nonEmpty = records.filter((r) => !(r.fields.length === 1 && r.fields[0].trim() === ''));
    return { records: nonEmpty, unclosedQuoteAtEnd };
}

function isValidGtinCheckDigit(digits) {
    if (!/^\d{8}$|^\d{12}$|^\d{13}$|^\d{14}$/.test(digits)) return false;
    const body = digits.slice(0, -1);
    const expected = Number(digits[digits.length - 1]);
    let sum = 0;
    const len = body.length;
    for (let i = 0; i < len; i += 1) {
        const digit = Number(body[len - 1 - i]);
        sum += i % 2 === 0 ? digit * 3 : digit;
    }
    const calc = (10 - (sum % 10)) % 10;
    return calc === expected;
}

function detectPlatform(headersLower, requested) {
    if (requested === 'shopify' || requested === 'woocommerce') return requested;
    const set = new Set(headersLower);
    const shopifyHits = ['handle', 'variant sku', 'variant price', 'variant barcode', 'option1 name', 'option1 value']
        .filter((k) => set.has(k)).length;
    const wooHits = ['regular price', 'sale price', 'sku', 'type', 'gtin, upc, ean, or isbn', 'published']
        .filter((k) => set.has(k)).length;
    if (wooHits > shopifyHits && !set.has('handle')) return 'woocommerce';
    return 'shopify';
}

function normalizeEuropeanPrice(val) {
    const cleaned = val.replace(/[$€£¥\s]/g, '');
    if (cleaned.includes('.') && cleaned.includes(',')) {
        return cleaned.replace(/\./g, '').replace(',', '.');
    }
    return cleaned.replace(',', '.');
}

export function auditShopifyCsvText(input = {}) {
    if (typeof input.csvText !== 'string' || input.csvText.trim().length === 0) {
        throw new Error('"csvText" must be a non-empty CSV string.');
    }
    const byteLength = Buffer.byteLength(input.csvText, 'utf8');
    if (byteLength > MAX_CSV_BYTES) {
        throw new Error(`"csvText" exceeds ${MAX_CSV_BYTES} bytes (5 MiB) safety limit.`);
    }

    const requestedPlatform = input.platform === undefined ? 'auto' : String(input.platform).trim().toLowerCase();
    if (!['auto', 'shopify', 'woocommerce'].includes(requestedPlatform)) {
        throw new Error('"platform" must be "auto", "shopify", or "woocommerce".');
    }

    const maxIssueDetails = input.maxIssueDetails === undefined ? 100 : input.maxIssueDetails;
    if (typeof maxIssueDetails !== 'number' || !Number.isInteger(maxIssueDetails) || maxIssueDetails < 1 || maxIssueDetails > 500) {
        throw new Error('"maxIssueDetails" must be an integer between 1 and 500.');
    }

    const allIssues = [];
    const issueCountsByCode = {};
    const addIssue = (issue) => {
        issueCountsByCode[issue.code] = (issueCountsByCode[issue.code] || 0) + 1;
        allIssues.push(issue);
    };

    let csvText = input.csvText;
    const hasUtf8Bom = csvText.startsWith('\uFEFF');
    if (hasUtf8Bom) {
        addIssue({
            severity: 'error',
            code: 'UTF8_BOM_HEADER_CORRUPTION',
            lineNumber: 1,
            column: '(first header)',
            rawValue: '\\uFEFF...',
            message: 'File begins with a UTF-8 BOM (\\uFEFF). Shopify often parses the first header as "\\uFEFFHandle" instead of "Handle", rejecting every row.',
            suggestedFix: 'Re-export or save as "UTF-8 (without BOM)" using a text editor or clean CSV utility (do NOT open and re-save in Excel).',
        });
        csvText = csvText.slice(1);
    }

    // 检查是否误用欧式分号分隔符（欧洲区 Excel 默认行为）
    const firstLine = csvText.split(/\r?\n/, 1)[0] || '';
    const commaCount = (firstLine.match(/,/g) || []).length;
    const semicolonCount = (firstLine.match(/;/g) || []).length;
    let delimiter = ',';
    if (semicolonCount >= 2 && commaCount === 0) {
        delimiter = ';';
        addIssue({
            severity: 'error',
            code: 'SEMICOLON_DELIMITER_DETECTED',
            lineNumber: 1,
            column: '(header)',
            rawValue: ';',
            message: 'Header row uses semicolons (;) instead of standard commas (,). European Excel exports often produce semicolon-delimited CSVs that fail Shopify import.',
            suggestedFix: 'Convert the field delimiter from semicolons (;) to RFC 4180 standard commas (,) while quoting fields containing commas.',
        });
    }

    const { records, unclosedQuoteAtEnd } = parseCsvRecords(csvText, delimiter);
    if (records.length === 0) {
        throw new Error('CSV contains no parseable rows.');
    }

    if (unclosedQuoteAtEnd) {
        addIssue({
            severity: 'error',
            code: 'UNCLOSED_QUOTE_IN_CSV',
            lineNumber: records[records.length - 1].lineNumber,
            column: '(row)',
            rawValue: '"',
            message: 'Detected an unclosed double-quote (") before end-of-file. This causes columns to merge and corrupts subsequent rows.',
            suggestedFix: 'Escape literal double-quotes inside text/HTML fields as doubled quotes ("") and close every quoted cell.',
        });
    }

    const rawHeaders = records[0].fields.map((h) => h.trim());
    const headersLower = rawHeaders.map((h) => h.toLowerCase());
    const platform = detectPlatform(headersLower, requestedPlatform);

    const colIndex = (candidates) => {
        for (const name of candidates) {
            const idx = headersLower.indexOf(name);
            if (idx !== -1) return idx;
        }
        return -1;
    };

    const idxHandle = colIndex(['handle']);
    const idxTitle = colIndex(['title', 'name']);
    const idxOpt1Name = colIndex(['option1 name']);
    const idxOpt1Val = colIndex(['option1 value']);
    const idxOpt2Val = colIndex(['option2 value']);
    const idxOpt3Val = colIndex(['option3 value']);
    const idxSku = colIndex(['variant sku', 'sku']);
    const idxBarcode = colIndex(['variant barcode', 'gtin, upc, ean, or isbn', 'barcode', 'ean', 'upc', 'gtin']);
    const idxPrice = colIndex(['variant price', 'regular price', 'price']);
    const idxComparePrice = colIndex(['variant compare at price', 'sale price']);
    const idxImageSrc = colIndex(['image src', 'images', 'variant image']);
    const idxPublished = colIndex(['published']);

    if (platform === 'shopify') {
        if (idxHandle === -1) {
            addIssue({
                severity: 'error',
                code: 'MISSING_REQUIRED_HEADER_HANDLE',
                lineNumber: 1,
                column: 'Handle',
                rawValue: rawHeaders.join(', '),
                message: 'Required Shopify column "Handle" is missing from the header row.',
                suggestedFix: 'Add a "Handle" column with lowercase URL-safe slugs (e.g., "classic-cotton-tee").',
            });
        }
        if (idxTitle === -1) {
            addIssue({
                severity: 'warning',
                code: 'MISSING_TITLE_HEADER',
                lineNumber: 1,
                column: 'Title',
                rawValue: rawHeaders.join(', '),
                message: 'Shopify column "Title" is missing. New products require a Title on their first row.',
                suggestedFix: 'Include the "Title" column for all new product creations.',
            });
        }
    } else if (platform === 'woocommerce' && idxTitle === -1 && idxSku === -1) {
        addIssue({
            severity: 'error',
            code: 'MISSING_WOOCOMMERCE_KEY_HEADERS',
            lineNumber: 1,
            column: 'Name / SKU',
            rawValue: rawHeaders.join(', '),
            message: 'WooCommerce CSV requires at least "Name" or "SKU" column headers.',
            suggestedFix: 'Use standard WooCommerce exporter headers such as Name, SKU, Regular price, Sale price.',
        });
    }

    const expectedColCount = rawHeaders.length;
    const seenHandles = new Map(); // handle -> { firstLine, hasTitle, option1Name, variantCombos: Set }
    const seenSkus = new Map(); // sku -> firstLine

    for (let r = 1; r < records.length; r += 1) {
        const rec = records[r];
        const { lineNumber, fields } = rec;

        if (fields.length !== expectedColCount) {
            addIssue({
                severity: 'error',
                code: 'COLUMN_COUNT_MISMATCH',
                lineNumber,
                column: '(row)',
                rawValue: `${fields.length} columns (expected ${expectedColCount})`,
                message: `Row has ${fields.length} columns, but header defines ${expectedColCount}. Unquoted commas or broken quotes will shift prices/SKUs into wrong columns.`,
                suggestedFix: 'Wrap fields containing commas or line breaks in double quotes ("...") and match the header column count.',
            });
        }

        // 全列乱码扫描
        for (let c = 0; c < fields.length; c += 1) {
            const cell = fields[c];
            if (cell && MOJIBAKE_RE.test(cell)) {
                addIssue({
                    severity: 'warning',
                    code: 'ENCODING_MOJIBAKE_DETECTED',
                    lineNumber,
                    column: rawHeaders[c] || `Column ${c + 1}`,
                    rawValue: cell.slice(0, 80),
                    message: 'Detected UTF-8 mojibake or replacement character (U+FFFD), typically caused by opening UTF-8 CSV in Windows-1252 Excel.',
                    suggestedFix: 'Re-export the original supplier sheet directly as UTF-8 CSV without saving through legacy ANSI/Windows-1252 Excel.',
                });
            }
        }

        const getVal = (idx) => (idx !== -1 && idx < fields.length ? fields[idx].trim() : '');

        // Shopify Handle / Title / Option 结构检查
        if (platform === 'shopify' && idxHandle !== -1) {
            const handle = getVal(idxHandle);
            const title = getVal(idxTitle);
            const opt1Name = getVal(idxOpt1Name);
            const opt1Val = getVal(idxOpt1Val);
            const opt2Val = getVal(idxOpt2Val);
            const opt3Val = getVal(idxOpt3Val);

            if (!handle) {
                addIssue({
                    severity: 'error',
                    code: 'MISSING_HANDLE',
                    lineNumber,
                    column: rawHeaders[idxHandle],
                    rawValue: '',
                    message: 'Row is missing a required Shopify "Handle". Shopify will reject this row during import.',
                    suggestedFix: 'Fill in a lowercase URL-friendly handle (e.g., "ceramic-mug-12oz"). Variant rows must repeat their parent product Handle.',
                });
            } else {
                if (INVALID_HANDLE_RE.test(handle)) {
                    addIssue({
                        severity: 'warning',
                        code: 'INVALID_HANDLE_FORMAT',
                        lineNumber,
                        column: rawHeaders[idxHandle],
                        rawValue: handle,
                        message: `Handle "${handle}" contains uppercase letters, spaces, or non-URL-safe characters.`,
                        suggestedFix: `Normalize to "${handle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}".`,
                    });
                }

                if (!seenHandles.has(handle)) {
                    seenHandles.set(handle, {
                        firstLine: lineNumber,
                        hasTitle: Boolean(title),
                        option1Name: opt1Name,
                        variantCombos: new Set(),
                        rowCount: 1,
                    });
                    if (idxTitle !== -1 && !title) {
                        addIssue({
                            severity: 'error',
                            code: 'MISSING_PRODUCT_TITLE_ON_FIRST_ROW',
                            lineNumber,
                            column: rawHeaders[idxTitle],
                            rawValue: '',
                            message: `First row for Handle "${handle}" is missing "Title".`,
                            suggestedFix: 'Provide the product Title on the first row of each Handle group.',
                        });
                    }
                    if (idxOpt1Name !== -1 && idxOpt1Val !== -1 && !opt1Name && opt1Val) {
                        addIssue({
                            severity: 'error',
                            code: 'MISSING_OPTION1_NAME',
                            lineNumber,
                            column: rawHeaders[idxOpt1Name],
                            rawValue: '',
                            message: `Option1 Value "${opt1Val}" is set, but "Option1 Name" is blank on the first row for "${handle}".`,
                            suggestedFix: 'Set "Option1 Name" (e.g., "Title", "Size", or "Color") on the first row of this Handle.',
                        });
                    }
                } else {
                    const group = seenHandles.get(handle);
                    group.rowCount += 1;
                    // 非纯附图行（带价格或 SKU）若缺少 Option1 Value，在多变体场景会导入报错
                    const hasVariantData = Boolean(getVal(idxPrice) || getVal(idxSku) || getVal(idxBarcode));
                    if (hasVariantData && idxOpt1Val !== -1 && !opt1Val) {
                        addIssue({
                            severity: 'error',
                            code: 'MISSING_VARIANT_OPTION1_VALUE',
                            lineNumber,
                            column: rawHeaders[idxOpt1Val],
                            rawValue: '',
                            message: `Additional variant row for Handle "${handle}" has SKU/price data but is missing "Option1 Value".`,
                            suggestedFix: 'Populate "Option1 Value" (e.g., "Large" or "Blue") for every variant row.',
                        });
                    }
                }

                if (idxOpt1Val !== -1 && opt1Val) {
                    const group = seenHandles.get(handle);
                    const comboKey = `${opt1Val}||${opt2Val}||${opt3Val}`;
                    if (group.variantCombos.has(comboKey)) {
                        addIssue({
                            severity: 'error',
                            code: 'DUPLICATE_VARIANT_OPTION_COMBINATION',
                            lineNumber,
                            column: rawHeaders[idxOpt1Val],
                            rawValue: comboKey.replace(/\|\|+/g, ' / '),
                            message: `Duplicate variant option combination for Handle "${handle}": "${comboKey.replace(/\|\|+$/g, '')}". Shopify rejects duplicate variant options.`,
                            suggestedFix: 'Make each variant option combination unique under the same Handle, or remove the duplicate row.',
                        });
                    } else {
                        group.variantCombos.add(comboKey);
                    }
                }
            }
        }

        // 条码与 SKU 科学计数法 / 前导零 / 校验位检查
        const barcodeVal = getVal(idxBarcode);
        if (barcodeVal) {
            const colName = rawHeaders[idxBarcode];
            if (SCIENTIFIC_NOTATION_RE.test(barcodeVal)) {
                addIssue({
                    severity: 'error',
                    code: 'SCIENTIFIC_NOTATION_BARCODE_CORRUPTION',
                    lineNumber,
                    column: colName,
                    rawValue: barcodeVal,
                    message: `Barcode "${barcodeVal}" has been corrupted into scientific notation by Excel (trailing digits are permanently rounded to zeros).`,
                    suggestedFix: 'Recover original barcode from the untouched supplier file (do NOT open/save in Excel) and format barcodes as plain text strings.',
                });
            } else if (/^\d+$/.test(barcodeVal)) {
                if (barcodeVal.length === 11 || barcodeVal.length === 12 || barcodeVal.length === 7) {
                    if (barcodeVal.length === 11 && isValidGtinCheckDigit(`0${barcodeVal}`)) {
                        addIssue({
                            severity: 'error',
                            code: 'BARCODE_MISSING_LEADING_ZERO',
                            lineNumber,
                            column: colName,
                            rawValue: barcodeVal,
                            message: `11-digit barcode "${barcodeVal}" passes UPC-A Mod-10 checksum when prefixed with "0" ("0${barcodeVal}")—Excel likely stripped a leading zero.`,
                            suggestedFix: `Restore leading zero to "0${barcodeVal}" as plain text (do not re-save in Excel).`,
                        });
                    } else if (barcodeVal.length === 7 && isValidGtinCheckDigit(`0${barcodeVal}`)) {
                        addIssue({
                            severity: 'error',
                            code: 'BARCODE_MISSING_LEADING_ZERO',
                            lineNumber,
                            column: colName,
                            rawValue: barcodeVal,
                            message: `7-digit barcode "${barcodeVal}" passes EAN-8 checksum when prefixed with "0" ("0${barcodeVal}").`,
                            suggestedFix: `Restore leading zero to "0${barcodeVal}" as plain text.`,
                        });
                    } else if (barcodeVal.length === 12 && !isValidGtinCheckDigit(barcodeVal)) {
                        if (isValidGtinCheckDigit(`0${barcodeVal}`)) {
                            addIssue({
                                severity: 'error',
                                code: 'BARCODE_MISSING_LEADING_ZERO',
                                lineNumber,
                                column: colName,
                                rawValue: barcodeVal,
                                message: `12-digit barcode "${barcodeVal}" fails UPC-A checksum, but passes EAN-13 checksum with leading zero ("0${barcodeVal}").`,
                                suggestedFix: `Restore leading zero to "0${barcodeVal}" as plain text.`,
                            });
                        } else {
                            addIssue({
                                severity: 'warning',
                                code: 'INVALID_GTIN_CHECK_DIGIT',
                                lineNumber,
                                column: colName,
                                rawValue: barcodeVal,
                                message: `12-digit barcode "${barcodeVal}" fails standard UPC-A Mod-10 check digit validation.`,
                                suggestedFix: 'Verify barcode digits against the supplier spec sheet.',
                            });
                        }
                    }
                } else if ((barcodeVal.length === 8 || barcodeVal.length === 13 || barcodeVal.length === 14) && !isValidGtinCheckDigit(barcodeVal)) {
                    addIssue({
                        severity: 'warning',
                        code: 'INVALID_GTIN_CHECK_DIGIT',
                        lineNumber,
                        column: colName,
                        rawValue: barcodeVal,
                        message: `${barcodeVal.length}-digit barcode "${barcodeVal}" fails standard GTIN Mod-10 check digit validation.`,
                        suggestedFix: 'Verify the barcode against supplier packaging; check for truncated or swapped digits.',
                    });
                }
            }
        }

        const skuVal = getVal(idxSku);
        if (skuVal) {
            const skuCol = rawHeaders[idxSku];
            if (SCIENTIFIC_NOTATION_RE.test(skuVal)) {
                addIssue({
                    severity: 'error',
                    code: 'SCIENTIFIC_NOTATION_SKU_CORRUPTION',
                    lineNumber,
                    column: skuCol,
                    rawValue: skuVal,
                    message: `SKU "${skuVal}" was converted into scientific notation by Excel.`,
                    suggestedFix: 'Restore the original SKU string from the raw supplier export without opening/saving in Excel.',
                });
            }
            if (seenSkus.has(skuVal)) {
                addIssue({
                    severity: 'warning',
                    code: 'DUPLICATE_SKU',
                    lineNumber,
                    column: skuCol,
                    rawValue: skuVal,
                    message: `Duplicate SKU "${skuVal}" already appeared on line ${seenSkus.get(skuVal)}.`,
                    suggestedFix: 'Assign a unique SKU per sellable variant to avoid inventory sync collisions.',
                });
            } else {
                seenSkus.set(skuVal, lineNumber);
            }
        }

        // 价格检测：欧式逗号翻百倍陷阱、货币符号、负数、Compare At < Price
        const checkPriceField = (idx, label) => {
            const raw = getVal(idx);
            if (!raw) return null;
            const colName = rawHeaders[idx] || label;

            if (EU_DECIMAL_PRICE_RE.test(raw)) {
                const fixed = normalizeEuropeanPrice(raw);
                addIssue({
                    severity: 'error',
                    code: 'EUROPEAN_COMMA_PRICE_100X_BUG',
                    lineNumber,
                    column: colName,
                    rawValue: raw,
                    message: `Price "${raw}" uses a European decimal comma. Shopify strips commas and imports "${raw}" as 100x higher (e.g., "19,99" becomes "$1,999.00")!`,
                    suggestedFix: `Replace "${raw}" with standard dot-decimal format "${fixed}" (no thousands separators or currency symbols).`,
                });
                return Number(fixed);
            }

            if (CURRENCY_SYMBOL_RE.test(raw)) {
                const fixed = raw.replace(/[^0-9.-]/g, '');
                addIssue({
                    severity: 'error',
                    code: 'CURRENCY_SYMBOL_IN_PRICE',
                    lineNumber,
                    column: colName,
                    rawValue: raw,
                    message: `Price "${raw}" contains currency symbols or codes. Shopify/WooCommerce require plain numeric values.`,
                    suggestedFix: `Strip currency symbols and use "${fixed}".`,
                });
                const parsed = Number(fixed);
                return Number.isFinite(parsed) ? parsed : null;
            }

            const num = Number(raw);
            if (!Number.isFinite(num)) {
                addIssue({
                    severity: 'error',
                    code: 'NON_NUMERIC_PRICE',
                    lineNumber,
                    column: colName,
                    rawValue: raw,
                    message: `Price "${raw}" is not a valid decimal number.`,
                    suggestedFix: 'Use a plain dot-decimal number such as "29.95".',
                });
                return null;
            }
            if (num < 0) {
                addIssue({
                    severity: 'error',
                    code: 'NEGATIVE_PRICE',
                    lineNumber,
                    column: colName,
                    rawValue: raw,
                    message: `Price "${raw}" is negative.`,
                    suggestedFix: 'Set a non-negative price (e.g., "0.00" or positive amount).',
                });
            }
            return num;
        };

        const priceNum = checkPriceField(idxPrice, 'Variant Price');
        const compareNum = checkPriceField(idxComparePrice, 'Variant Compare At Price');
        if (platform === 'shopify' && priceNum !== null && compareNum !== null && compareNum > 0 && compareNum < priceNum) {
            addIssue({
                severity: 'warning',
                code: 'COMPARE_AT_PRICE_LOWER_THAN_PRICE',
                lineNumber,
                column: rawHeaders[idxComparePrice],
                rawValue: `${compareNum} < ${priceNum}`,
                message: `Compare At Price (${compareNum}) is lower than Variant Price (${priceNum}); storefront strike-through discount will not display as expected.`,
                suggestedFix: 'Set Variant Compare At Price higher than Variant Price (or leave blank if not on sale).',
            });
        }

        // 图片 URL 协议检查
        const imgUrl = getVal(idxImageSrc);
        if (imgUrl && !/^https:\/\//i.test(imgUrl)) {
            addIssue({
                severity: 'warning',
                code: 'NON_HTTPS_IMAGE_URL',
                lineNumber,
                column: rawHeaders[idxImageSrc],
                rawValue: imgUrl.slice(0, 120),
                message: `Image URL "${imgUrl.slice(0, 60)}" does not start with https:// (relative paths or insecure http:// links often fail remote fetch).`,
                suggestedFix: 'Use a publicly reachable direct https:// image URL.',
            });
        }

        // Published 布尔值规范检查（Shopify）
        const pubVal = getVal(idxPublished);
        if (platform === 'shopify' && pubVal && !/^(true|false)$/i.test(pubVal)) {
            addIssue({
                severity: 'warning',
                code: 'NON_BOOLEAN_PUBLISHED_FLAG',
                lineNumber,
                column: rawHeaders[idxPublished],
                rawValue: pubVal,
                message: `Shopify "Published" value "${pubVal}" should be "TRUE" or "FALSE" (localized Excel values like "WAHR"/"VRAI" or "1"/"0" can fail).`,
                suggestedFix: 'Normalize to uppercase "TRUE" or "FALSE".',
            });
        }
    }

    const errorCount = allIssues.filter((i) => i.severity === 'error').length;
    const warningCount = allIssues.filter((i) => i.severity === 'warning').length;
    const healthScore = Math.max(0, Math.min(100, 100 - errorCount * 15 - warningCount * 4));
    const importReadiness = errorCount > 0 ? 'blocked_fix_errors_first' : (warningCount > 0 ? 'review_warnings_before_import' : 'ready_to_import');

    return {
        status: 'audited',
        platformDetected: platform,
        delimiterDetected: delimiter,
        summary: {
            totalDataRows: Math.max(0, records.length - 1),
            headerCount: rawHeaders.length,
            hasUtf8Bom,
            errorCount,
            warningCount,
            totalIssueCount: allIssues.length,
            healthScore,
            importReadiness,
            issueCountsByCode,
        },
        issuesTruncated: allIssues.length > maxIssueDetails,
        issues: allIssues.slice(0, maxIssueDetails),
        excelProtectionTip:
            'IMPORTANT: Never open and re-save supplier CSV files directly in Microsoft Excel. Excel silently converts 12-13 digit UPC/EAN barcodes into scientific notation (1.23E+11), strips leading zeros from SKUs/barcodes, and rewrites decimals/delimiters by locale. Use a UTF-8 CSV preflight tool or import columns strictly as Text.',
    };
}
