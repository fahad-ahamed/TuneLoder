# tunnel/ — TuneLoad-এর পুরো tunnel সিস্টেম (AWS-এ যেভাবে চলে, হুবহু এটাই)

এই ফোল্ডারে **সার্ভারে আসলে যে ফাইলগুলো চলছে সেগুলোর হুবহু কপি** আছে:

| ফাইল | AWS-এ কোথায় থাকে | কাজ |
|---|---|---|
| `tunnelwatch.py` | `/root/tunnelwatch.py` | আউটবাউন্ড watchdog — YouTube-এর bot-block এড়াতে engine-এর egress path (WARP ↔ direct) auto-rotate করে; admin-এর egressMode (auto/warp/direct/all) respect করে |
| `tunnelwatch.service` | `/etc/systemd/system/tunnelwatch.service` | উপরের watchdog চালানোর systemd unit |
| `tunnel-http.service` | `/etc/systemd/system/tunnel-http.service` | ইনবাউন্ড HTTPS tunnel (cloudflared quick tunnel → 127.0.0.1:3000) — বাইরের ভিজিটরের পাবলিক লিংক |
| `tunnel-vidpeek.service` | `/etc/systemd/system/tunnel-vidpeek.service` | অন্য প্রজেক্টের (VidPeek) টানেল — রেফারেন্স হিসেবে রাখা, TuneLoad-এর সাথে সম্পর্ক নেই |

পুরো ব্যাখ্যা, কমান্ড, WARP সেটআপ আর troubleshooting — মূল রিপোর `[TUNNEL.md](../TUNNEL.md)`-তে।

## নতুন সার্ভারে বসানো (AWS-এর মতো)

```bash
sudo cp tunnel/tunnelwatch.py /root/tunnelwatch.py && sudo chmod 700 /root/tunnelwatch.py
sudo cp tunnel/tunnelwatch.service tunnel/tunnel-http.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now tunnelwatch.service tunnel-http.service
systemctl status tunnelwatch tunnel-http --no-pager | head -12
tail -f /var/log/tunnelwatch.log   # PATH SWITCH / probe FAIL লাইভ দেখা যায়
```

প্রয়োজন হলে (egress-এর জন্য): `curl -fsSL https://pkg.cloudflareclient.com/install.sh | sudo bash`
তারপর `warp-cli --accept-tos mode proxy` (TUNNEL.md §২)।

⚠️ Quick tunnel restart-এ নতুন URL দেয় (`journalctl -u tunnel-http | grep trycloudflare`)।
স্থায়ী লিংক দরকার হলে named tunnel — TUNNEL.md §৩।
