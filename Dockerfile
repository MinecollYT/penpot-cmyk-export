# syntax=docker/dockerfile:1
# Statisches Ausliefern des Penpot-Plugins. Manifest-URL: http(s)://<host>/manifest.json
FROM nginx:alpine

COPY <<'EOF' /etc/nginx/conf.d/default.conf
server {
    listen 80;
    server_name _;
    root /usr/share/nginx/html;
    index index.html;
    server_tokens off;
    charset utf-8;
    charset_types text/html text/css application/javascript application/json image/svg+xml;

    gzip on;
    gzip_types application/javascript text/css application/json image/svg+xml application/wasm;

    # Penpot laedt manifest.json und plugin.js per fetch von einer anderen Origin
    add_header Access-Control-Allow-Origin "*" always;
    add_header X-Content-Type-Options "nosniff" always;

    location = /manifest.json {
        add_header Access-Control-Allow-Origin "*" always;
        add_header X-Content-Type-Options "nosniff" always;
        add_header Cache-Control "no-cache" always;
    }

    location = /index.html {
        add_header Access-Control-Allow-Origin "*" always;
        add_header X-Content-Type-Options "nosniff" always;
        add_header Cache-Control "no-cache" always;
        add_header Content-Security-Policy "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; base-uri 'none'; form-action 'none'" always;
    }

    location ~ \.wasm$ {
        types { }
        default_type application/wasm;
        add_header Access-Control-Allow-Origin "*" always;
        add_header X-Content-Type-Options "nosniff" always;
        add_header Cache-Control "public, max-age=86400" always;
    }

    location ~ \.(icc|icm)$ {
        types { }
        default_type application/vnd.iccprofile;
        add_header Access-Control-Allow-Origin "*" always;
        add_header X-Content-Type-Options "nosniff" always;
        add_header Cache-Control "no-cache" always;
    }

    location / {
        add_header Access-Control-Allow-Origin "*" always;
        add_header X-Content-Type-Options "nosniff" always;
        add_header Cache-Control "no-cache" always;
        try_files $uri $uri/ =404;
    }
}
EOF

COPY manifest.json plugin.js index.html app.js export.js pdf-vector.js i18n.js icon.svg /usr/share/nginx/html/
COPY lib/ /usr/share/nginx/html/lib/
COPY profiles/ /usr/share/nginx/html/profiles/

EXPOSE 80
