# Deploying the server to Oracle Cloud Free Tier (always-on, auto-starts on boot)

Goal: the server runs permanently in the background on the VPS — it's
already running before you ever open TalkApp, and comes back automatically
if the VPS reboots or the process crashes.

## 1. Create the VM
1. Sign up at oracle.com/cloud/free
2. Create Compute → Instance → pick an "Always Free" shape (the Ampere A1
   or the VM.Standard.E2.1.Micro), Ubuntu 22.04/24.04 image
3. Download the SSH key it gives you, note the instance's public IP
4. Under the instance's networking / security list, open TCP port **8787**
   (and 443/80 too if you set up HTTPS later) to 0.0.0.0/0

## 2. SSH in and install Node.js
```bash
ssh -i your-key.pem ubuntu@<VPS_PUBLIC_IP>
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
```

## 3. Copy the server code onto the VPS
From your own machine (not the VPS):
```bash
scp -i your-key.pem -r server ubuntu@<VPS_PUBLIC_IP>:/tmp/talkapp-server
```
Then on the VPS:
```bash
sudo mkdir -p /opt/talkapp
sudo mv /tmp/talkapp-server /opt/talkapp/server
cd /opt/talkapp/server
sudo npm install
sudo useradd -r -s /bin/false talkapp
sudo chown -R talkapp:talkapp /opt/talkapp
```

## 4. Install it as a systemd service (this is the automation)
```bash
sudo cp /opt/talkapp/server/deploy/talkapp.service /etc/systemd/system/talkapp.service
sudo nano /etc/systemd/system/talkapp.service   # set a real JWT_SECRET
sudo systemctl daemon-reload
sudo systemctl enable talkapp     # starts automatically on every boot
sudo systemctl start talkapp      # starts it right now
```

Check it's running:
```bash
sudo systemctl status talkapp
curl http://localhost:8787/api/servers   # should return 401 (missing token), not connection refused
```

If it ever crashes, `Restart=always` in the service file brings it back
within 3 seconds — no manual intervention needed.

## 5. Point the app at it
In TalkApp's login screen, Server address = `http://<VPS_PUBLIC_IP>:8787`.
This address never changes (it's a static VM), so you set it once and
forget it.

## Useful commands going forward
```bash
sudo systemctl restart talkapp   # after you update the code
sudo journalctl -u talkapp -f    # live logs
```

## Optional: HTTPS (recommended once this isn't just a test)
Point a free subdomain (e.g. from DuckDNS) at the VPS IP, then put Caddy
in front exactly as described in the main README — Caddy also runs as its
own systemd service and renews certs automatically, so it needs no
ongoing attention either.
