// Small independent connectivity probe. No FTShare quota, no snapshots.
const routes = {
  rank: 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=1&num=75&sort=amount&asc=0&node=hs_a&symbol=&_s_r_a=page',
  quote: 'https://qt.gtimg.cn/q=sh600519,sz000001,sz300750,sh688981',
  tencent: 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=sh600519,day,,,60,',
  sina: 'https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=sh600519&scale=240&ma=no&datalen=60'
};
for (const [name, url] of Object.entries(routes)) {
  try {
    const r = await fetch(url, {signal:AbortSignal.timeout(15000),redirect:'error'});
    if (!r.ok) throw Error('HTTP '+r.status);
    const data = name==='quote' ? (await r.text()).trim().split('\n') : await r.json();
    const list = name==='tencent' ? data.data.sh600519.day : data;
    console.log(name, list.length, name==='quote' ? list[0].split('~')[30] :
      name==='tencent' ? list.at(-1)[0] : name==='sina' ? list.at(-1).day : list[0].ticktime);
    if (!Array.isArray(list) || !list.length) throw Error('empty');
  } catch(e) {
    console.error(name, e.cause?.code ?? e.message);
    process.exitCode=1;
  }
}
