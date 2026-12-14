import os
import uuid
from dotenv import load_dotenv

# Load environment variables: ai-service/.env first, then backend/.env
_here = os.path.dirname(os.path.abspath(__file__))
load_dotenv(os.path.join(_here, ".env"))
load_dotenv(os.path.join(_here, "..", ".env"))

B2_KEY_ID = os.environ.get("B2_KEY_ID")
B2_APPLICATION_KEY = os.environ.get("B2_APPLICATION_KEY")
B2_BUCKET_NAME = os.environ.get("B2_BUCKET_NAME", "rwa-tokenization-storage")
B2_DOWNLOAD_URL_TTL = int(os.environ.get("B2_DOWNLOAD_URL_TTL_SECONDS", "604800"))

_api = None
_bucket_id = os.environ.get("B2_BUCKET_ID")


def _get_api():
    """ Lazily create and authorize a b2sdk B2Api instance. """
    global _api
    if _api is not None:
        return _api

    if not B2_KEY_ID or not B2_APPLICATION_KEY:
        raise RuntimeError(
            "Backblaze B2 credentials are not configured "
            "(B2_KEY_ID / B2_APPLICATION_KEY)"
        )

    from b2sdk.v2 import B2Api, InMemoryAccountInfo

    info = InMemoryAccountInfo()
    api = B2Api(info)
    api.authorize_account("production", B2_KEY_ID, B2_APPLICATION_KEY)
    _api = api
    return api


def _get_bucket_id(api):
    global _bucket_id
    if _bucket_id:
        return _bucket_id
    for b in api.list_buckets():
        if b.get_name() == B2_BUCKET_NAME:
            _bucket_id = b.get_id()
            return _bucket_id
    raise RuntimeError(f"Backblaze B2 bucket not found: {B2_BUCKET_NAME}")


def _authorized_url(api, file_name, download_name=None):
    """ Build a temporary authorized download URL for a private B2 object. """
    bucket_id = _get_bucket_id(api)
    kwargs = {
        "bucket_id": bucket_id,
        "file_name_prefix": file_name,
        "valid_duration_in_seconds": min(max(B2_DOWNLOAD_URL_TTL, 1), 604800),
    }
    if download_name:
        kwargs["b2_content_disposition"] = f'attachment; filename="{download_name}"'
    token = api.get_download_authorization(**kwargs).authorization_token
    return f"{api.download_url}/file/{B2_BUCKET_NAME}/{file_name}?Authorization={token}"


def upload_to_b2(file_path, folder="ai-processed"):
    """
    Upload a local file to Backblaze B2.

    Args:
        file_path (str): Local path to the file
        folder (str): B2 key prefix/folder

    Returns:
        dict: {'success', 'url', 'file_name'} — url is an authorized download URL
    """
    try:
        api = _get_api()
        bucket_id = _get_bucket_id(api)

        safe_folder = "".join(c if c.isalnum() or c in "-_" else "_" for c in folder)
        ext = os.path.splitext(file_path)[1].lower()
        file_name = f"{safe_folder}/{uuid.uuid4().hex}-{os.path.basename(file_path)}{ext}"

        with open(file_path, "rb") as f:
            data = f.read()

        api.upload_bytes(
            bucket_id=bucket_id,
            file_name=file_name,
            data=data,
        )

        # Remove the local file after successful upload
        if os.path.exists(file_path):
            os.remove(file_path)

        return {
            "success": True,
            "url": _authorized_url(api, file_name),
            "file_name": file_name,
        }
    except Exception as e:
        print(f"B2 upload error: {e}")
        return {"success": False, "error": str(e)}


def upload_image(file_path, folder="ai-images"):
    """ Upload an image to B2. """
    return upload_to_b2(file_path, folder)


def upload_document(file_path, folder="ai-documents"):
    """ Upload a document to B2. """
    return upload_to_b2(file_path, folder)


def delete_from_b2(file_name):
    """
    Delete a file from B2 by object key.

    Args:
        file_name (str): B2 object key

    Returns:
        dict: {'success', ...}
    """
    try:
        api = _get_api()
        bucket_id = _get_bucket_id(api)
        file_info = api.get_file_info_by_name(bucket_id, file_name)
        api.delete_file_version(file_info.file_id_, file_name)
        return {"success": True}
    except Exception as e:
        print(f"B2 deletion error: {e}")
        return {"success": False, "error": str(e)}
