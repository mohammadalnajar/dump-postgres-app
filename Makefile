# Short names for the usual commands. "make" shows them.

APP  := dump_postgres_app
PROD_FILES := docker-compose.yml:docker-compose.prod.yml
PROD := COMPOSE_FILE=$(PROD_FILES) docker compose

.DEFAULT_GOAL := help
.PHONY: help up down logs status ps health reset-password dev check test test-image validate update \
        prod build-prod up-prod down-prod restart-prod redeploy-prod deploy-prod setup-networks clean

help: ## Show this list
	@awk 'BEGIN { FS = ":.*## " } /^##@/ { printf "\n%s\n", substr($$0, 5) } /^[a-z-]+:.*## / { printf "  make %-16s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

##@ On this machine
up: ## Build and start the app at http://localhost:8080
	docker compose build
	@scripts/folders.sh
	docker compose up -d --wait || { docker logs --tail 40 $(APP); exit 1; }
	@$(MAKE) --no-print-directory first-account

down: ## Stop it
	docker compose down

##@ On a server with a reverse proxy
deploy-prod: setup-networks redeploy-prod ## First time: create the networks, build and start

redeploy-prod: validate ## After an update: build first, then swap, then wait until it answers
	$(PROD) build
	@COMPOSE_FILE=$(PROD_FILES) scripts/folders.sh
	$(PROD) up -d --wait || { docker logs --tail 40 $(APP); exit 1; }
	@$(MAKE) --no-print-directory first-account status

update: ## Get the newest version from git
	git pull --ff-only

prod: build-prod up-prod ## Build and start, without any checks

build-prod: ## Only build the image
	$(PROD) build

up-prod: ## Only start
	@COMPOSE_FILE=$(PROD_FILES) scripts/folders.sh
	$(PROD) up -d

down-prod: ## Stop
	$(PROD) down

restart-prod: ## Stop and start
	$(PROD) restart

setup-networks: ## Create the Docker networks "proxy" and "db_net" when they are missing
	@for name in proxy db_net; do docker network inspect $$name > /dev/null 2>&1 || docker network create $$name; done

##@ Every day
logs: ## Follow the log
	docker logs -f --tail 100 $(APP)

status: ## Is it running and healthy?
	@docker inspect --format '{{.Name}}: {{.State.Status}}, {{.State.Health.Status}}' $(APP) 2> /dev/null || echo "$(APP) is not running"

ps: ## All containers on this machine
	@docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}'

health: ## Ask the app itself
	@docker exec $(APP) wget -q -O - http://127.0.0.1:8080/health && echo

reset-password: ## Forgot your password? This sets a new one
	docker exec -it $(APP) node server/cli.ts reset-password

clean: ## Remove the container and the image. Backups and settings stay
	docker compose down --rmi local --volumes

##@ Working on the app
dev: node_modules ## Start it with live reload at http://localhost:5173
	npm run dev

check: node_modules ## Types and code style
	npm run check

test: node_modules ## Every test (needs PostgreSQL on this machine)
	npm test
	npm run test:integration
	npm run test:e2e

test-image: ## The same in Docker, against PostgreSQL 14 to 19
	npm run test:image

validate: ## Check the settings before a deployment
	@docker info > /dev/null 2>&1 || { echo "Docker is not running."; exit 1; }
	@$(PROD) config --quiet
	@echo "The settings are valid."

# Not in the list above: a step of other commands.
.PHONY: first-account

first-account:
	@docker logs $(APP) 2>&1 | grep -F 'to create your account' | tail -1 || true

node_modules: package-lock.json
	npm ci
	@touch node_modules
