FROM mcr.microsoft.com/playwright:v1.64.1-noble
RUN apt-get update && apt-get install -y --no-install-recommends libnss3-tools iptables && rm -rf /var/lib/apt/lists/*
RUN npm install -g playwright@1.64.1
COPY start.sh browser.cjs /
CMD ["bash", "/start.sh"]
