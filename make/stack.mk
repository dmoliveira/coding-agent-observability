.PHONY: up down status logs open verify keepalive-on keepalive-off keepalive-status

up: ## Start the local Langfuse stack
	@$(PYTHON) scripts/stack/manage.py up

down: ## Disable keepalive, stop the stack, and preserve all data volumes
	@$(PYTHON) scripts/stack/manage.py down

keepalive-on: ## Start the stack at login and recover it on macOS
	@$(PYTHON) scripts/stack/keepalive.py on

keepalive-off: ## Disable automatic startup and recovery; leave containers running
	@$(PYTHON) scripts/stack/keepalive.py off

keepalive-status: ## Show automatic startup and recovery status
	@$(PYTHON) scripts/stack/keepalive.py status

status: ## Show container status
	@$(PYTHON) scripts/stack/manage.py status

verify: ## Check server health, authentication and loopback bindings
	@$(PYTHON) scripts/stack/verify.py

logs: ## Follow Langfuse logs (which may contain sensitive information)
	@$(PYTHON) scripts/stack/manage.py logs

open: ## Open Langfuse in your default browser
	@$(PYTHON) scripts/stack/manage.py open
