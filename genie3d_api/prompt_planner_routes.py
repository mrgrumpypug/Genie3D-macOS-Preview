"""Local planning is cancellable and does not start image or mesh generation."""
import asyncio
import threading

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from . import prompt_planner_runtime as runtime
from .prompt_planner import plan_variations

router = APIRouter(prefix='/prompt-planner', tags=['Local prompt planner'])


class PlanRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=4000)
    count: int = Field(ge=1, le=10000)
    seed: int = Field(ge=0, le=2147483647)


async def _owned_request(request, operation):
    cancel = threading.Event()
    task = asyncio.create_task(asyncio.to_thread(operation, cancel))
    async def watch_disconnect():
        # Await ASGI receive directly. Polling Request.is_disconnected uses an
        # immediately cancelled receive on some Starlette/AnyIO combinations,
        # which can miss real disconnects while a long model call is running.
        while True:
            message = await request.receive()
            if message['type'] == 'http.disconnect':
                cancel.set()
                return
    disconnect = asyncio.create_task(watch_disconnect())
    try:
        await asyncio.wait({task, disconnect}, return_when=asyncio.FIRST_COMPLETED)
        if disconnect.done():
            cancel.set()
        return await asyncio.shield(task)
    except runtime.PlannerCancelled as error:
        raise HTTPException(499, 'Prompt planning cancelled.') from error
    except FileNotFoundError as error:
        raise HTTPException(409, 'Download the local prompt planner first.') from error
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    except (OSError, RuntimeError, TimeoutError) as error:
        raise HTTPException(503, 'The local prompt planner could not finish. Retry or check its local diagnostic log.') from error
    finally:
        cancel.set()
        disconnect.cancel()
        try:
            await disconnect
        except (Exception, asyncio.CancelledError):
            pass
        if not task.done():
            # Cancellation must not orphan a process after the HTTP task exits.
            try:
                await asyncio.shield(task)
            except (Exception, asyncio.CancelledError):
                pass


@router.get('/status')
async def planner_status():
    return runtime.status()


@router.post('/install')
async def planner_install(request: Request):
    return await _owned_request(request, lambda cancel: runtime.install(cancel))


@router.post('/plan')
async def planner_plan(body: PlanRequest, request: Request):
    return await _owned_request(request, lambda cancel: plan_variations(body.prompt, body.count, body.seed, cancel))
