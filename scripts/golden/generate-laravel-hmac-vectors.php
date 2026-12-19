<?php
// Generates golden HMAC vectors from the real Laravel implementations (read-only include).
$eco = $argv[1];
require $eco . '/supplier-engine/ratehawk/app/Services/InternalApi/HmacSignatureService.php';
require $eco . '/app/Services/Suppliers/Internal/CoreInternalHmacService.php';
$sa = new App\Services\InternalApi\HmacSignatureService();
$core = new App\Services\Suppliers\Internal\CoreInternalHmacService();
$secret = 'golden-secret-not-real-0123456789abcdef';
$bodies = [
  ['POST', '/internal/v1/search/hotels', '', json_encode(['checkin_date'=>'2026-12-31','residency'=>'gb','hids'=>[10004834],'rooms'=>[['adults'=>2,'children_ages'=>[]]], 'name'=>'Zoë/Ünïcode €'], JSON_UNESCAPED_SLASHES|JSON_UNESCAPED_UNICODE), 'core', 'ratehawk', 'sandbox'],
  ['GET', '/internal/v1/health', '', '', 'core', 'ratehawk', 'sandbox'],
  ['post', 'internal/v1/offers/prebook?x=1', 'a=1&b=2', '{"quote_token_id":"abc"}', ' Core ', 'RATEHAWK', 'SandBox'],
  ['POST', '/internal/v1/events/supplier', '', json_encode(['event_id'=>'e1','payload'=>['state'=>'in_flight']], JSON_UNESCAPED_SLASHES|JSON_UNESCAPED_UNICODE), 'ratehawk', 'core', 'sandbox'],
];
$out = ['secret' => $secret, 'requests' => [], 'acks' => [], 'core_idempotency' => null];
foreach ($bodies as $i => [$m, $p, $q, $b, $s, $r, $e]) {
  $ts = (string) (1766000000 + $i); $nonce = str_repeat(dechex($i + 10), 32); $key = 'core_to_ratehawk_v1';
  $canon = $sa->buildCanonicalRequestString($m, $p, $q, $b, $ts, $nonce, $key, $s, $r, $e, 'V1');
  $sig = $sa->signRequest($secret, $m, $p, $q, $b, $ts, $nonce, $key, $s, $r, $e, 'V1');
  $coreSig = $core->signRequest($secret, $m, $p, $q, $b, $ts, $nonce, $key, $s, $r, $e, 'V1');
  if ($sig !== $coreSig) { fwrite(STDERR, "core/standalone mismatch\n"); exit(1); }
  $out['requests'][] = compact('m','p','q','b','ts','nonce','key','s','r','e','canon','sig');
  $resp = json_encode(['status'=>'ok','schema_version'=>'v1','i'=>$i], JSON_UNESCAPED_SLASHES);
  foreach ([200, 422] as $code) {
    $out['acks'][] = ['ts'=>$ts,'nonce'=>$nonce,'status'=>$code,'body'=>$resp,'sender'=>$r,'recipient'=>$s,'ack'=>$sa->signAck($secret, $ts, $nonce, $code, $resp, $r, $s)];
  }
}
$ts = '1766000100'; $nonce = str_repeat('f', 32);
$out['core_idempotency'] = ['ts'=>$ts,'nonce'=>$nonce,'idem'=>'IDEM-123',
  'canon'=>$core->buildCanonicalRequestString('POST','/internal/v1/bookings/commit','','{}',$ts,$nonce,'core_to_ratehawk_v1','core','ratehawk','sandbox','v1','IDEM-123'),
  'sig'=>$core->signRequest($secret,'POST','/internal/v1/bookings/commit','','{}',$ts,$nonce,'core_to_ratehawk_v1','core','ratehawk','sandbox','v1','IDEM-123')];
echo json_encode($out, JSON_PRETTY_PRINT|JSON_UNESCAPED_SLASHES|JSON_UNESCAPED_UNICODE), "\n";
